import { env } from 'cloudflare:workers';
import {
  type AppContext,
  consumeEvent,
  createConcept,
  createScheme,
  createSpace,
  createTag,
  deleteTag,
  setConceptBroader,
  updateTag,
} from '@contentworker/application';
import { createD1Store } from '@contentworker/db';
import type { DomainEvent } from '@contentworker/domain';
import { RecordingWebhookSender } from '@contentworker/test-kit';
import { describe, expect, it } from 'vitest';
import { isTaxonomyRepairTick } from '../src/heartbeat';
import { newPurgePlan, planPurges } from '../src/purges';

/**
 * Delivery caches its taxonomy reads (labels, slugs, counts) under the scope's tag, like every
 * other read: a vocabulary change must purge it, or an archive page keeps a renamed tag.
 */
const store = createD1Store(env.DB);

describe('taxonomy changes in the engine', () => {
  it('purge the scope’s Delivery cache when a tag is created, changed or deleted', async () => {
    const ctx: AppContext = {
      store,
      clock: { now: () => new Date() },
      ids: { newId: () => crypto.randomUUID() },
    };
    const spaceId = `engine-taxonomy-${crypto.randomUUID().slice(0, 8)}`;
    await createSpace(ctx, { spaceId, name: 'Taxonomy', defaultLocale: 'en-US' });
    const scope = { spaceId, environmentId: 'main' };

    const tag = await createTag(ctx, scope, { name: 'Purged' });
    await updateTag(ctx, scope, tag.id, { slug: 'purged-tag' });
    await deleteTag(ctx, scope, tag.id);

    const rows = await env.DB.prepare(
      "select payload from outbox where json_extract(payload, '$.scope.spaceId') = ? and json_extract(payload, '$.type') = 'taxonomy.changed' order by rowid",
    )
      .bind(spaceId)
      .all<{ payload: string }>();
    const events = rows.results.map((r) => JSON.parse(r.payload) as DomainEvent);
    expect(events).toHaveLength(3);

    const plan = newPurgePlan();
    for (const e of events) {
      // The consumer has no effect of its own for it, and must not fail on it.
      await consumeEvent(ctx, { sender: new RecordingWebhookSender() }, e);
      await planPurges(ctx, plan, e);
    }
    expect([...plan.delivery]).toEqual([`cw:${spaceId}:main`]);
    expect(plan.media.size + plan.revoked.size).toBe(0);
  });

  it('persists a new parent with a scoped change event that plans a Delivery purge', async () => {
    const ctx: AppContext = {
      store,
      clock: { now: () => new Date() },
      ids: { newId: () => crypto.randomUUID() },
    };
    const spaceId = 'tree-' + crypto.randomUUID().slice(0, 8);
    await createSpace(ctx, { spaceId, name: 'Tree', defaultLocale: 'en-US' });
    const scope = { spaceId, environmentId: 'main' };
    const scheme = await createScheme(ctx, scope, { name: 'Topics' });
    const parent = await createConcept(ctx, scope, { schemeId: scheme.id, prefLabel: 'Animals' });
    const child = await createConcept(ctx, scope, { schemeId: scheme.id, prefLabel: 'Cats' });
    await setConceptBroader(ctx, scope, child.id, parent.id);
    expect(await store.taxonomy.getConcept(scope, child.id)).toMatchObject({
      broaderId: parent.id,
    });
    const rows = await env.DB.prepare(
      "select payload from outbox where json_extract(payload, '$.termId') = ? and json_extract(payload, '$.type') = 'taxonomy.changed' order by rowid",
    )
      .bind(child.id)
      .all<{ payload: string }>();
    expect(rows.results).toHaveLength(2);
    const event = JSON.parse(rows.results[1]!.payload) as DomainEvent;
    const plan = newPurgePlan();
    await consumeEvent(ctx, { sender: new RecordingWebhookSender() }, event);
    await planPurges(ctx, plan, event);
    expect([...plan.delivery]).toEqual([`cw:${spaceId}:main`]);
  });

  it('repairs taxonomy once a day, on the 04:15 UTC tick', () => {
    expect(isTaxonomyRepairTick(Date.UTC(2026, 0, 1, 4, 15))).toBe(true);
    expect(isTaxonomyRepairTick(Date.UTC(2026, 0, 1, 4, 16))).toBe(false);
    expect(isTaxonomyRepairTick(Date.UTC(2026, 0, 1, 3, 15))).toBe(false);
  });
});
