import {
  addEntryToRelease,
  createContentType,
  createEntry,
  createRelease,
  createSpace,
  deleteRelease,
  getEntry,
  getPublishedEntry,
  getRelease,
  publishContentType,
  publishEntry,
  publishRelease,
  requestAssetZip,
  SYSTEM_CALLER,
  updateEntry,
} from '@contentworker/application';
import { TransactionConflictError } from '@contentworker/ports';
import { FixedClock } from '@contentworker/test-kit';
import { expect, it } from 'vitest';
import { createD1Store } from '../src/store';
import { testDb } from './env';

async function setup() {
  const store = createD1Store(testDb);
  const ctx = { store, clock: new FixedClock(), ids: { newId: () => crypto.randomUUID() } };
  const scope = { spaceId: crypto.randomUUID(), environmentId: 'main' };
  await createSpace(ctx, { spaceId: scope.spaceId, name: 'test', defaultLocale: 'en-US' });
  return { store, ctx, scope };
}
async function releaseFixture() {
  const fixture = await setup();
  const { ctx, scope } = fixture;
  await createContentType(ctx, SYSTEM_CALLER, scope, {
    apiId: 'article',
    name: 'Article',
    displayField: 'title',
    fields: [
      {
        apiId: 'title',
        name: 'Title',
        type: 'Symbol',
        localized: false,
        required: true,
        position: 0,
      },
    ],
  });
  await publishContentType(ctx, scope, 'article');
  const draft = (title: string) =>
    createEntry(ctx, scope, { contentTypeApiId: 'article', fields: { title: { 'en-US': title } } });
  const first = await draft('A');
  const second = await draft('B');
  const release = await createRelease(ctx, scope, { title: 'Launch' });
  await addEntryToRelease(ctx, scope, release.id, { entityId: first.entry.id });
  return { ...fixture, first, second, release };
}

it('admits three concurrent ZIP requests and commits only their outbox events', async () => {
  const { ctx, scope, store } = await setup();
  const jobs = await Promise.allSettled(
    Array.from({ length: 4 }, () => requestAssetZip(ctx, scope, { assetIds: ['selected'] })),
  );
  expect(jobs.filter((j) => j.status === 'fulfilled')).toHaveLength(3);
  expect(jobs.find((j) => j.status === 'rejected')?.reason).toMatchObject({ code: 'conflict' });
  expect(
    (await store.assetZips.list(scope, 50)).filter((j) => j.status === 'pending'),
  ).toHaveLength(3);
  const events = await testDb
    .prepare(
      "SELECT count(*) AS n FROM outbox WHERE json_extract(payload,'$.scope.spaceId')=? AND json_extract(payload,'$.type')='asset_zip.requested'",
    )
    .bind(scope.spaceId)
    .first<{ n: number }>();
  expect(events?.n).toBe(3);
});

it('refuses a member add after a concurrent publish', async () => {
  const { ctx, scope, store, first, second, release } = await releaseFixture();
  const add = store.releases.addItem.bind(store.releases);
  store.releases.addItem = async (...args) => {
    await publishRelease(ctx, scope, release.id);
    return add(...args);
  };
  await expect(
    addEntryToRelease(ctx, scope, release.id, { entityId: second.entry.id }),
  ).rejects.toBeInstanceOf(TransactionConflictError);
  const actual = await getRelease(ctx, scope, release.id);
  expect(actual.release.status).toBe('published');
  expect(actual.items.map((i) => i.entityId)).toEqual([first.entry.id]);
  expect((await getPublishedEntry(ctx, scope, first.entry.id)).fields.title).toEqual({
    'en-US': 'A',
  });
  await expect(getPublishedEntry(ctx, scope, second.entry.id)).rejects.toThrow(/not.*found/i);
});

it('refuses a delete after a concurrent publish and keeps the membership', async () => {
  const { ctx, scope, store, first, release } = await releaseFixture();
  const del = store.releases.delete.bind(store.releases);
  store.releases.delete = async (...args) => {
    await publishRelease(ctx, scope, release.id);
    return del(...args);
  };
  await expect(deleteRelease(ctx, scope, release.id)).rejects.toBeInstanceOf(
    TransactionConflictError,
  );
  expect(await getRelease(ctx, scope, release.id)).toMatchObject({
    release: { status: 'published' },
    items: [{ entityId: first.entry.id }],
  });
  expect((await getPublishedEntry(ctx, scope, first.entry.id)).fields.title).toEqual({
    'en-US': 'A',
  });
});

it('commits only one launch notification for concurrent publishes', async () => {
  const { ctx, scope, store, release } = await releaseFixture();
  const uow = store.withTransaction.bind(store);
  let unlock!: () => void;
  const gate = new Promise<void>((r) => {
    unlock = r;
  });
  let count = 0;
  store.withTransaction = (fn) =>
    uow(async (tx) => {
      const result = await fn(tx);
      if (++count === 2) unlock();
      await gate;
      return result;
    });
  const results = await Promise.allSettled([
    publishRelease(ctx, scope, release.id),
    publishRelease(ctx, scope, release.id),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  const countRows = await testDb
    .prepare(
      "SELECT count(*) AS n FROM outbox WHERE json_extract(payload,'$.releaseId')=? AND json_extract(payload,'$.type')='release.published'",
    )
    .bind(release.id)
    .first<{ n: number }>();
  expect(countRows?.n).toBe(1);
});

it('a publish with expectedVersion preserves a concurrently saved draft', async () => {
  const { ctx, scope, store, first } = await releaseFixture();
  const uow = store.withTransaction.bind(store);
  const version = first.entry.currentVersion;
  store.withTransaction = (fn) =>
    uow(async (tx) => {
      store.withTransaction = uow;
      const result = await fn(tx);
      const saved = await updateEntry(
        ctx,
        scope,
        first.entry.id,
        { title: { 'en-US': 'B' } },
        { expectedVersion: version },
      );
      expect(saved.entry.currentVersion).toBe(version + 1);
      return result;
    });
  await expect(
    publishEntry(ctx, scope, first.entry.id, { expectedVersion: version }),
  ).rejects.toBeInstanceOf(TransactionConflictError);
  const after = await getEntry(ctx, scope, first.entry.id);
  expect(after.entry.currentVersion).toBe(version + 1);
  await expect(getPublishedEntry(ctx, scope, first.entry.id)).rejects.toThrow(/not.*found/i);
  expect(after.fields.title?.['en-US']).toBe('B');
});

it.each(['add', 'replace action'])(
  'rolls back publish after a membership change (%s)',
  async (change) => {
    const { ctx, scope, store, first, second, release } = await releaseFixture();
    const uow = store.withTransaction.bind(store);
    store.withTransaction = (fn) =>
      uow(async (tx) => {
        const result = await fn(tx);
        await addEntryToRelease(
          ctx,
          scope,
          release.id,
          change === 'add'
            ? { entityId: second.entry.id }
            : { entityId: first.entry.id, action: 'unpublish' },
        );
        return result;
      });
    await expect(publishRelease(ctx, scope, release.id)).rejects.toBeInstanceOf(
      TransactionConflictError,
    );
    const after = await getRelease(ctx, scope, release.id);
    expect(after.release.status).toBe('open');
    expect(after.items).toHaveLength(change === 'add' ? 2 : 1);
    await expect(getPublishedEntry(ctx, scope, first.entry.id)).rejects.toThrow(/not.*found/i);
  },
);
