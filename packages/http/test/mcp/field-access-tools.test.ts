import { createHash } from 'node:crypto';
import { InProcessAgentRuntime, makeActivities } from '@contentworker/agent-runtime';
import {
  type AppContext,
  createAIAction,
  createContentType,
  createEntry,
  createSpace,
  createTask,
  getEntry,
  publishContentType,
  publishEntry,
  SYSTEM_CALLER,
  unpublishEntry,
  updateContentType,
} from '@contentworker/application';
import { type FieldDefinition, type Principal, SCOPES } from '@contentworker/domain';
import {
  FakeBlobStore,
  FakePasswordHasher,
  FixedClock,
  InMemoryContentStore,
  InMemoryVectorStore,
  LocalEmbeddingsProvider,
  SequenceIdGenerator,
  StubAIProvider,
} from '@contentworker/test-kit';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import type { McpDeps } from '../../src/mcp/deps';
import { buildServer } from '../../src/mcp/server';

const SPACE = 'space-1';
const scope = { spaceId: SPACE, environmentId: 'main' };
// May not read internalNotes, may read but not write price, which is required.
const writer: Principal = {
  spaceId: SPACE,
  kind: 'cma',
  scopes: [SCOPES.previewRead, SCOPES.contentWrite],
  contentGrants: [
    {
      contentTypeApiId: 'listing',
      actions: ['read', 'write'],
      deniedFields: ['internalNotes'],
      readOnlyFields: ['price'],
    },
  ],
};
// Holds the coarse write scope, but its role only reads the type.
const reader: Principal = {
  ...writer,
  contentGrants: [{ contentTypeApiId: 'listing', actions: ['read'] }],
};
// Holds the coarse write scope, and a role over another type only.
const outsider: Principal = {
  ...writer,
  contentGrants: [{ contentTypeApiId: 'page', actions: ['read', 'write'] }],
};

async function setup(principal: Principal = writer) {
  const model = new StubAIProvider((req) =>
    req.outputSchema ? { value: 'Filled', summary: 'S' } : 'Out',
  );
  const ctx: AppContext = {
    store: new InMemoryContentStore(),
    clock: new FixedClock(),
    ids: new SequenceIdGenerator('m'),
    passwords: new FakePasswordHasher(),
  };
  const deps: McpDeps = {
    ctx,
    ai: model,
    rag: { embeddings: new LocalEmbeddingsProvider(8), vectors: new InMemoryVectorStore() },
    hasher: { hash: (v) => createHash('sha256').update(v).digest('hex') },
    adminToken: 'admin',
    agents: new InProcessAgentRuntime(makeActivities({ ctx, ai: new StubAIProvider(() => ({})) })),
    blob: new FakeBlobStore(),
  };
  await createSpace(ctx, { spaceId: SPACE, name: 'Site', defaultLocale: 'en-US' });
  const field = (apiId: string, type: FieldDefinition['type'], position: number) =>
    ({ apiId, name: apiId, type, localized: false, required: false, position }) as FieldDefinition;
  await createContentType(ctx, SYSTEM_CALLER, scope, {
    apiId: 'listing',
    name: 'Listing',
    displayField: 'title',
    fields: [
      field('title', 'Symbol', 0),
      field('internalNotes', 'Text', 1),
      { ...field('price', 'Number', 2), required: true },
    ],
  });
  await publishContentType(ctx, scope, 'listing');
  const { entry } = await createEntry(ctx, scope, {
    contentTypeApiId: 'listing',
    fields: {
      title: { 'en-US': 'A' },
      internalNotes: { 'en-US': 'secret' },
      price: { 'en-US': 100 },
    },
  });

  const server = buildServer(deps, principal);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: { space: SPACE, ...args } })) as {
      isError?: boolean;
      content?: { type: string; text?: string }[];
    };
    const text = r.content?.find((c) => c.type === 'text')?.text ?? 'null';
    return { isError: r.isError === true, text };
  };
  return { ctx, id: entry.id, call, model, embeddings: deps.rag.embeddings };
}

describe('entry management over MCP', () => {
  it('persists only valid drafts and refuses the entire batch for a denied field', async () => {
    const { ctx, call } = await setup({
      ...writer,
      contentGrants: [
        {
          contentTypeApiId: 'listing',
          actions: ['read', 'write'],
          deniedFields: ['internalNotes'],
        },
      ],
    });
    const item = {
      contentTypeApiId: 'listing',
      fields: { title: { 'en-US': 'B' }, price: { 'en-US': 5 } },
    };
    const create = (items: unknown[]) => call('entries_bulk_create', { items });
    const denied = await create([
      item,
      { ...item, fields: { ...item.fields, internalNotes: { 'en-US': 'no' } } },
    ]);
    expect(denied.isError).toBe(true);
    expect(await ctx.store.entries.list(scope, {})).toHaveLength(1);
    const res = await create([
      item,
      { contentTypeApiId: 'listing', fields: { price: { 'en-US': 'wrong' } } },
    ]);
    expect(res.isError, res.text).toBe(false);
    const summary = JSON.parse(res.text);
    expect(summary).toMatchObject({
      action: 'create',
      succeeded: 1,
      failed: 1,
      results: [{ ok: true }, { ok: false, id: '#1' }],
    });
    expect(await getEntry(ctx, scope, summary.results[0].id)).toMatchObject({
      entry: { status: 'draft' },
      fields: item.fields,
    });
    expect(await ctx.store.entries.list(scope, {})).toHaveLength(2);
    expect((await create([])).isError).toBe(true);
  });

  it('shows a published reverse link until unpublish and refuses an unreadable target', async () => {
    const { ctx, call, id } = await setup();
    const type = await ctx.store.contentTypes.get(scope, 'listing');
    await updateContentType(ctx, SYSTEM_CALLER, scope, 'listing', {
      fields: [
        ...(type?.fields ?? []),
        {
          apiId: 'related',
          name: 'Related',
          localized: false,
          required: false,
          type: 'Link',
          linkType: 'Entry',
          position: 3,
        } as FieldDefinition,
      ],
    });
    await publishContentType(ctx, scope, 'listing');
    await publishEntry(ctx, scope, id);
    const source = await createEntry(ctx, scope, {
      contentTypeApiId: 'listing',
      fields: { price: { 'en-US': 1 }, related: { 'en-US': { id, linkType: 'Entry' } } },
    });
    const read = async () => JSON.parse((await call('entries_reverse_references', { id })).text);
    expect(await read()).toEqual({ items: [] });
    await publishEntry(ctx, scope, source.entry.id);
    expect(await read()).toMatchObject({
      items: [{ fromEntryId: source.entry.id, fromField: 'related', toId: id }],
    });
    await unpublishEntry(ctx, scope, source.entry.id);
    expect(await read()).toEqual({ items: [] });
    const denied = await setup(outsider);
    expect((await denied.call('entries_reverse_references', { id: denied.id })).isError).toBe(true);
  });

  it('embeds only readable text and skips provider calls when the requested locale has no text', async () => {
    const { call, id, embeddings } = await setup({
      ...writer,
      scopes: [...writer.scopes, SCOPES.searchRead],
    });
    const embed = vi.spyOn(embeddings, 'embed');
    const res = await call('content_embedding', { id, locale: 'en-US' });
    expect(res.isError, res.text).toBe(false);
    const result = JSON.parse(res.text);
    expect(result).toMatchObject({
      entryId: id,
      locale: 'en-US',
      dimensions: 8,
      modelId: 'local-hash-v1',
    });
    expect(result.vector).toHaveLength(8);
    expect(embed.mock.calls[0]?.[0][0]).toContain('A');
    expect(embed.mock.calls[0]?.[0][0]).not.toContain('secret');
    for (const tool of ['content_related', 'content_duplicates', 'content_embedding']) {
      const empty = await call(tool, { id, locale: 'de' });
      expect(empty.isError, empty.text).toBe(false);
      if (tool === 'content_embedding') expect(JSON.parse(empty.text).vector).toEqual([]);
      else expect(JSON.parse(empty.text)).toEqual([]);
    }
    expect(embed).toHaveBeenCalledTimes(1);
  });
});

describe('a restricted writer over MCP', () => {
  it('reads its own field rules by name, never the values, and is refused outside its space', async () => {
    const { call } = await setup();
    const me = await call('auth_me', {});
    expect(me.isError, me.text).toBe(false);
    expect(JSON.parse(me.text)).toMatchObject({
      spaceId: SPACE,
      restricted: true,
      fieldRules: {
        types: { listing: { deniedFields: ['internalNotes'], readOnlyFields: ['price'] } },
        others: { deniedFields: [], readOnlyFields: [] },
      },
      contentActions: { types: { listing: ['read', 'write', 'delete'] }, others: [] },
    });
    expect(me.text).not.toContain('secret');
    expect((await call('auth_me', { space: 'elsewhere' })).isError).toBe(true);
  });

  it('keeps the fields it may not write when it saves, and answers without the hidden ones', async () => {
    const { ctx, id, call } = await setup();
    const edit = { title: { 'en-US': 'B' } };

    const checked = await call('entries_validate', { id, fields: edit });
    expect(checked.isError, checked.text).toBe(false);
    expect(JSON.parse(checked.text).fields).toEqual({
      title: { 'en-US': 'B' },
      price: { 'en-US': 100 },
    });

    // price is required and read-only: the save keeps it rather than failing without it.
    const saved = await call('entries_update', { id, fields: edit });
    expect(saved.isError, saved.text).toBe(false);
    expect(JSON.parse(saved.text).fields).toEqual({
      title: { 'en-US': 'B' },
      price: { 'en-US': 100 },
    });
    expect(saved.text).not.toContain('secret');

    const stored = await getEntry(ctx, scope, id);
    expect(stored.entry.currentVersion).toBe(2);
    expect(stored.fields).toEqual({
      title: { 'en-US': 'B' },
      internalNotes: { 'en-US': 'secret' },
      price: { 'en-US': 100 },
    });
  });

  it('counts an issue in a field it may not read, never naming it', async () => {
    const { ctx, call } = await setup();
    // Saved without internalNotes; someone else's rule then makes it required.
    const { entry } = await createEntry(ctx, scope, {
      contentTypeApiId: 'listing',
      fields: { title: { 'en-US': 'Bare' }, price: { 'en-US': 5 } },
    });
    const type = await ctx.store.contentTypes.get(scope, 'listing');
    await updateContentType(ctx, SYSTEM_CALLER, scope, 'listing', {
      fields: (type?.fields ?? []).map((f) =>
        f.apiId === 'internalNotes' ? { ...f, required: true } : f,
      ),
    });
    await publishContentType(ctx, scope, 'listing');
    const edit = { title: { 'en-US': 'Edited' } };
    for (const [tool, args] of [
      ['entries_update', { id: entry.id, fields: edit }],
      ['entries_validate', { id: entry.id, fields: edit }],
      // A create can't send price (read-only, required) either: that issue is named, beside the count.
      ['entries_create', { contentType: 'listing', fields: edit }],
      ['entries_validate', { contentType: 'listing', fields: edit }],
    ] as const) {
      const res = await call(tool, args);
      expect(res.isError, `${tool}: ${res.text}`).toBe(true);
      expect(res.text).toContain('can’t read');
      expect(res.text).not.toMatch(/notes/i);
    }
    expect((await getEntry(ctx, scope, entry.id)).entry.currentVersion).toBe(1);
  });

  it('sets SEO without naming a field it may not read', async () => {
    const { ctx, call } = await setup();
    const { entry } = await createEntry(ctx, scope, {
      contentTypeApiId: 'listing',
      fields: { title: { 'en-US': 'Bare' }, price: { 'en-US': 5 } },
    });
    const type = await ctx.store.contentTypes.get(scope, 'listing');
    await updateContentType(ctx, SYSTEM_CALLER, scope, 'listing', {
      fields: [
        ...(type?.fields ?? []).map((f) =>
          f.apiId === 'internalNotes' ? { ...f, required: true } : f,
        ),
        {
          apiId: 'seo',
          name: 'SEO',
          type: 'Seo',
          localized: false,
          required: false,
          position: 3,
        } as FieldDefinition,
      ],
    });
    await publishContentType(ctx, scope, 'listing');
    const res = await call('entries_set_seo', { id: entry.id, title: 'Better' });
    expect(res.isError, res.text).toBe(true);
    expect(res.text).toContain('can’t read');
    expect(res.text).not.toMatch(/notes/i);
  });

  it('publishes without naming a dangling link in a field it may not read', async () => {
    const ghost = '01890000-0000-7000-8000-00000000dead';
    const publisher: Principal = {
      ...writer,
      scopes: [SCOPES.previewRead, SCOPES.contentWrite, SCOPES.contentPublish],
      contentGrants: [
        { contentTypeApiId: 'listing', actions: ['read', 'publish'], deniedFields: ['related'] },
      ],
    };
    const { ctx, call } = await setup(publisher);
    const type = await ctx.store.contentTypes.get(scope, 'listing');
    await updateContentType(ctx, SYSTEM_CALLER, scope, 'listing', {
      fields: [
        ...(type?.fields ?? []),
        {
          ...({ apiId: 'related', name: 'Related', localized: false, required: false } as const),
          type: 'Link',
          linkType: 'Entry',
          position: 3,
        } as FieldDefinition,
      ],
    });
    await publishContentType(ctx, scope, 'listing');
    // Someone else linked an entry that isn't there; saves don't check links, publishing does.
    const { entry } = await createEntry(ctx, scope, {
      contentTypeApiId: 'listing',
      fields: {
        title: { 'en-US': 'Linked' },
        price: { 'en-US': 5 },
        related: { 'en-US': { id: ghost, linkType: 'Entry' } },
      },
    });
    const res = await call('entries_publish', { id: entry.id });
    expect(res.isError, res.text).toBe(true);
    expect(res.text).toContain('can’t read');
    expect(res.text).not.toContain('related');
    expect(res.text).not.toContain(ghost);
  });

  it('still refuses a write to a field it may not write', async () => {
    const { call, id } = await setup();
    const res = await call('entries_update', {
      id,
      fields: { title: { 'en-US': 'B' }, price: { 'en-US': 1 } },
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('listing.price');
  });

  it('saves every field it read, the read-only ones sent back unchanged', async () => {
    const { ctx, call, id } = await setup();
    const edit = { title: { 'en-US': 'B' }, price: { 'en-US': 100 } };
    for (const tool of ['entries_validate', 'entries_update']) {
      const res = await call(tool, { id, fields: edit });
      expect(res.isError, `${tool}: ${res.text}`).toBe(false);
    }
    expect((await getEntry(ctx, scope, id)).fields).toEqual({
      title: { 'en-US': 'B' },
      internalNotes: { 'en-US': 'secret' },
      price: { 'en-US': 100 },
    });
    // The hidden field, even at its stored value, is still a write the role may not make.
    const hidden = await call('entries_update', {
      id,
      fields: { ...edit, internalNotes: { 'en-US': 'secret' } },
    });
    expect(hidden.isError).toBe(true);
    expect((await getEntry(ctx, scope, id)).entry.currentVersion).toBe(2);
  });

  it('duplicates without the fields it may not read; the copy keeps them', async () => {
    const { ctx, call, id } = await setup();
    const res = await call('entries_duplicate', { id });
    expect(res.isError, res.text).toBe(false);
    expect(res.text).not.toContain('secret');
    const copy = JSON.parse(res.text);
    expect(copy.fields).toEqual({ title: { 'en-US': 'A (copy)' }, price: { 'en-US': 100 } });

    const stored = await getEntry(ctx, scope, copy.entry.id);
    expect(stored.fields.internalNotes).toEqual({ 'en-US': 'secret' });
  });

  it('refuses a duplicate without write on the type, and leaves no copy behind', async () => {
    const { ctx, call, id } = await setup(reader);
    const res = await call('entries_duplicate', { id });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('content:write:listing');
    expect(await ctx.store.entries.list(scope, { contentTypeApiId: 'listing' })).toHaveLength(1);
  });

  describe('AI runs over an entry', () => {
    const action = (ctx: AppContext, targetField: string) =>
      createAIAction(ctx, scope, {
        name: 'Rewrite',
        promptTemplate: '{{field.title}} / {{field.internalNotes}}',
        targetField,
      });

    it('refuses every run on a type the role can’t read', async () => {
      const { ctx, call, id, model } = await setup(outsider);
      const { id: actionId } = await action(ctx, 'title');
      const runs: [string, Record<string, unknown>][] = [
        ['entry_translate', { id, targetLocale: 'en-US' }],
        ['entry_summarize', { id }],
        ['entry_autofill_field', { id, field: 'title' }],
        ['entry_suggest_tags', { id }],
        ['entry_apply_tags', { id, newTags: ['x'] }],
        ['ai_action_run', { id: actionId, entryId: id }],
      ];
      for (const [tool, args] of runs) {
        const res = await call(tool, args);
        expect(res.isError, tool).toBe(true);
        expect(res.text, tool).toContain('content:read:listing');
        expect(res.text, tool).not.toContain('secret');
      }
      expect(model.requests).toHaveLength(0);
    });

    it('never shows a denied field to the model or in the answer, and applies around it', async () => {
      const { ctx, call, id, model } = await setup();
      // No localized field, so nothing to translate: the answer comes straight from the entry.
      const translated = await call('entry_translate', { id, targetLocale: 'en-US', apply: true });
      expect(translated.isError, translated.text).toBe(false);
      expect(JSON.parse(translated.text).fields).toEqual({
        title: { 'en-US': 'A' },
        price: { 'en-US': 100 },
      });

      expect((await call('entry_summarize', { id })).isError).toBe(false);
      const intoPrice = await call('entry_summarize', { id, targetField: 'price', apply: true });
      expect(intoPrice.isError).toBe(true);
      expect(intoPrice.text).toContain('listing.price');

      const denied = await call('entry_autofill_field', { id, field: 'internalNotes' });
      expect(denied.isError).toBe(true);
      const filled = await call('entry_autofill_field', { id, field: 'title', apply: true });
      expect(filled.isError, filled.text).toBe(false);

      const { id: actionId } = await action(ctx, 'title');
      const ran = await call('ai_action_run', { id: actionId, entryId: id, apply: true });
      expect(ran.isError, ran.text).toBe(false);
      const { id: notesAction } = await action(ctx, 'internalNotes');
      expect(
        (await call('ai_action_run', { id: notesAction, entryId: id, apply: true })).isError,
      ).toBe(true);

      expect(model.requests.length).toBeGreaterThan(0);
      for (const r of model.requests) expect(`${r.system}\n${r.prompt}`).not.toContain('secret');
      const stored = await getEntry(ctx, scope, id);
      expect(stored.fields).toEqual({
        title: { 'en-US': 'Out' },
        internalNotes: { 'en-US': 'secret' },
        price: { 'en-US': 100 },
      });
    });

    it('refuses the entry-by-id tools on a type the role can’t reach', async () => {
      const { ctx, call, id, model } = await setup(outsider);
      const reads: [string, Record<string, unknown>][] = [
        ['entry_audit', { id }],
        ['entry_moderate', { id }],
        ['comments_list', { entryId: id }],
        ['tasks_list', { entryId: id }],
        ['workflow_transition', { entryId: id, workflowId: 'wf', toStepId: 's' }],
      ];
      for (const [tool, args] of reads) {
        const res = await call(tool, args);
        expect(res.isError, tool).toBe(true);
        expect(res.text, tool).toContain('content:read:listing');
      }
      const { id: taskId } = await createTask(ctx, scope, { entryId: id, body: 'do' });
      const writes: [string, Record<string, unknown>][] = [
        ['comments_add', { entryId: id, body: 'x' }],
        ['tasks_create', { entryId: id, body: 'x' }],
        ['tasks_resolve', { id: taskId }],
      ];
      for (const [tool, args] of writes) {
        const res = await call(tool, args);
        expect(res.isError, tool).toBe(true);
        expect(res.text, tool).toContain('content:read:listing');
      }
      expect((await ctx.store.tasks.get(scope, taskId))?.status).toBe('open');
      expect(await ctx.store.comments.listForEntry(scope, id)).toHaveLength(0);
      const tagged = await call('entries_set_metadata', { entryId: id, tags: [] });
      expect(tagged.isError).toBe(true);
      expect(tagged.text).toContain('content:write:listing');
      expect(model.requests).toHaveLength(0);
    });

    it('finds related entries only for a role that reads the type', async () => {
      const { call, id } = await setup({
        ...outsider,
        scopes: [...outsider.scopes, SCOPES.searchRead],
      });
      for (const tool of ['content_related', 'content_duplicates', 'content_embedding']) {
        const res = await call(tool, { id });
        expect(res.isError, tool).toBe(true);
        expect(res.text, tool).toContain('content:read:listing');
      }
      const { call: asWriter, id: own } = await setup({
        ...writer,
        scopes: [...writer.scopes, SCOPES.searchRead],
      });
      expect((await asWriter('content_related', { id: own })).isError).toBe(false);
    });

    it('audits without the denied field, and lets a writer coin vocabulary tags', async () => {
      const { call, id, model } = await setup();
      await call('entry_audit', { id });
      expect(model.requests).toHaveLength(1);
      expect(`${model.requests[0]?.system}\n${model.requests[0]?.prompt}`).not.toMatch(
        /secret|internalNotes/,
      );
      expect((await call('entry_moderate', { id })).isError).toBe(false);
      const fresh = await call('entry_apply_tags', { id, newTags: ['fresh'] });
      expect(fresh.isError, fresh.text).toBe(false);
      expect(JSON.parse(fresh.text).createdTags).toEqual([
        expect.objectContaining({ name: 'fresh' }),
      ]);
      expect((await call('comments_list', { entryId: id })).isError).toBe(false);
    });

    it('refuses an apply to a role that only reads the type', async () => {
      const { ctx, call, id, model } = await setup(reader);
      const res = await call('entry_autofill_field', { id, field: 'title', apply: true });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('content:write:listing');
      expect(model.requests).toHaveLength(0);
      expect((await getEntry(ctx, scope, id)).entry.currentVersion).toBe(1);
    });

    it('still runs for an unrestricted caller', async () => {
      const { ctx, call, id } = await setup({ ...writer, contentGrants: undefined });
      const res = await call('entry_translate', { id, targetLocale: 'en-US' });
      expect(res.isError, res.text).toBe(false);
      expect(JSON.parse(res.text).fields.internalNotes).toEqual({ 'en-US': 'secret' });
      const { id: actionId } = await action(ctx, 'title');
      expect((await call('ai_action_run', { id: actionId, entryId: id })).isError).toBe(false);
    });
  });
});
