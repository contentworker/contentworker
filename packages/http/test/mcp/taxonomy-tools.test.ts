import { createHash } from 'node:crypto';
import { InProcessAgentRuntime, makeActivities } from '@contentworker/agent-runtime';
import {
  type AppContext,
  createContentType,
  createEntry,
  createSpace,
  publishContentType,
  publishEntry,
  SYSTEM_CALLER,
  setEntryMetadata,
} from '@contentworker/application';
import { type Principal, SCOPES } from '@contentworker/domain';
import {
  FakePasswordHasher,
  FixedClock,
  InMemoryContentStore,
  InMemoryVectorStore,
  LocalEmbeddingsProvider,
  SequenceIdGenerator,
  StubAIProvider,
} from '@contentworker/test-kit';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { toolMutates } from '../../src/mcp/audit';
import type { McpDeps } from '../../src/mcp/deps';
import { buildServer } from '../../src/mcp/server';

const SPACE = 'space-1';
const scope = { spaceId: SPACE, environmentId: 'main' };
const admin: Principal = { spaceId: '*', kind: 'admin', scopes: Object.values(SCOPES) };
const reader: Principal = { spaceId: SPACE, kind: 'cpa', scopes: [SCOPES.previewRead] };

async function setup() {
  const ctx: AppContext = {
    store: new InMemoryContentStore(),
    clock: new FixedClock(),
    ids: new SequenceIdGenerator('m'),
    passwords: new FakePasswordHasher(),
  };
  const deps: McpDeps = {
    ctx,
    ai: new StubAIProvider(() => ({})),
    rag: { embeddings: new LocalEmbeddingsProvider(8), vectors: new InMemoryVectorStore() },
    hasher: { hash: (v) => createHash('sha256').update(v).digest('hex') },
    adminToken: 'admin',
    agents: new InProcessAgentRuntime(makeActivities({ ctx, ai: new StubAIProvider(() => ({})) })),
  };
  await createSpace(ctx, {
    spaceId: SPACE,
    name: 'Shop',
    defaultLocale: 'en-US',
    locales: ['en-US', 'de'],
  });
  await createContentType(ctx, SYSTEM_CALLER, scope, {
    apiId: 'story',
    name: 'Story',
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
  await publishContentType(ctx, scope, 'story');
  return { ctx, deps };
}

async function connect(deps: McpDeps, principal: Principal) {
  const server = buildServer(deps, principal);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  // The tools that declare themselves reads (`readOnlyHint`), which is what keeps them unaudited.
  const { tools } = await client.listTools();
  const reads = new Set(
    tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: { space: SPACE, ...args } })) as {
      isError?: boolean;
      content?: { type: string; text?: string }[];
    };
    const text = r.content?.find((c) => c.type === 'text')?.text ?? 'null';
    return {
      isError: r.isError === true,
      body: JSON.parse(text.startsWith('{') || text.startsWith('[') ? text : 'null') as never,
      text,
    };
  };
  return Object.assign(call, { reads });
}

describe('taxonomy tools (MCP), on the HTTP routes’ use-cases', () => {
  it('lists schemes, moves a concept and emits only successful changes', async () => {
    const { ctx, deps } = await setup();
    const call = await connect(deps, admin);
    const read = await connect(deps, reader);
    const scheme = (await call('taxonomy_create_scheme', { name: 'Topics' })).body as {
      id: string;
    };
    expect((await read('taxonomy_list_schemes')).body).toEqual([scheme]);
    const create = async (prefLabel: string) =>
      (await call('taxonomy_create_concept', { schemeId: scheme.id, prefLabel })).body as {
        id: string;
      };
    const parent = await create('Animals');
    const child = await create('Cats');
    const move = 'taxonomy_set_concept_broader';
    const args = { id: child.id, broaderId: parent.id };
    expect((await read(move, args)).isError).toBe(true);
    expect((await call(move, args)).body).toMatchObject({ broaderId: parent.id });
    expect((await call(move, { id: parent.id, broaderId: child.id })).isError).toBe(true);
    expect(await ctx.store.taxonomy.getConcept(scope, child.id)).toMatchObject({
      broaderId: parent.id,
    });
    expect((await call(move, { id: child.id, broaderId: null })).body).toMatchObject({
      broaderId: null,
    });
    const events = (await ctx.store.outbox.readPending(100)).filter(
      (e) => 'type' in e && e.type === 'taxonomy.changed',
    );
    expect(events.map((e) => e.termId)).toEqual([parent.id, child.id, child.id, child.id]);
    expect(read.reads.has('taxonomy_list_schemes')).toBe(true);
    expect(call.reads.has(move)).toBe(false);
  });

  it('reads current associations before publishing and checks the entry grant', async () => {
    const { ctx, deps } = await setup();
    const call = await connect(deps, admin);
    const read = await connect(deps, reader);
    const { entry } = await createEntry(ctx, scope, {
      contentTypeApiId: 'story',
      fields: { title: { 'en-US': 'One' } },
    });
    const args = { entryId: entry.id };
    const name = 'entries_get_metadata';
    expect(read.reads.has(name)).toBe(true);
    expect((await read(name, args)).body).toEqual({ tags: [], concepts: [] });
    const tag = (await call('taxonomy_create_tag', { name: 'News' })).body as { id: string };
    await call('entries_set_metadata', { ...args, tags: [tag.id] });
    expect((await read(name, args)).body).toEqual({ tags: [tag.id], concepts: [] });
    const denied = await connect(deps, { ...reader, contentGrants: [] });
    expect((await denied(name, args)).isError).toBe(true);
    expect((await read(name, { entryId: 'missing' })).isError).toBe(true);
  });

  it('creates, edits, looks up by slug and counts terms', async () => {
    const { ctx, deps } = await setup();
    const call = await connect(deps, admin);

    const created = await call('taxonomy_create_tag', {
      name: 'Featured',
      description: 'Front page',
      labels: { de: 'Empfohlen' },
    });
    expect(created.isError).toBe(false);
    const tag = created.body as { id: string; slug: string };
    expect(tag.slug).toBe('featured');
    expect((await call('taxonomy_create_tag', { name: 'X', slug: 'featured' })).isError).toBe(true);

    const updated = await call('taxonomy_update_tag', { id: tag.id, name: 'Highlights' });
    expect(updated.body).toMatchObject({ name: 'Highlights', slug: 'featured' });

    const { entry } = await createEntry(ctx, scope, {
      contentTypeApiId: 'story',
      fields: { title: { 'en-US': 'One' } },
    });
    await setEntryMetadata(ctx, scope, entry.id, { tags: [tag.id] });
    await publishEntry(ctx, scope, entry.id);

    const listed = (await call('taxonomy_list_tags')).body as {
      id: string;
      usage: { count: number };
    }[];
    expect(listed.find((t) => t.id === tag.id)?.usage.count).toBe(1);
    expect((await call('taxonomy_get_tag', { slug: 'featured', locale: 'de' })).body).toMatchObject(
      {
        label: 'Empfohlen',
        count: 1,
      },
    );

    const scheme = (await call('taxonomy_create_scheme', { name: 'Topics' })).body as {
      id: string;
    };
    const concept = (
      await call('taxonomy_create_concept', {
        schemeId: scheme.id,
        prefLabel: 'Cats',
        slug: 'felines',
      })
    ).body as { id: string };
    expect(
      (await call('taxonomy_update_concept', { id: concept.id, description: 'Purring' })).body,
    ).toMatchObject({ slug: 'felines', description: 'Purring' });
    expect((await call('taxonomy_get_concept', { slug: 'felines' })).body).toMatchObject({
      id: concept.id,
      schemeId: scheme.id,
    });
    expect((await call('taxonomy_repair')).body).toEqual({ slugsAssigned: 0 });
  });

  it('delivers localized term lists and slug lookups with published counts limited by grants', async () => {
    const { ctx, deps } = await setup();
    const manage = await connect(deps, admin);
    const tag = (
      await manage('taxonomy_create_tag', { name: 'Featured', labels: { de: 'Empfohlen' } })
    ).body as { id: string };
    const scheme = (await manage('taxonomy_create_scheme', { name: 'Topics' })).body as {
      id: string;
    };
    const concept = (
      await manage('taxonomy_create_concept', { schemeId: scheme.id, prefLabel: 'Cats' })
    ).body as { id: string };
    const { entry } = await createEntry(ctx, scope, {
      contentTypeApiId: 'story',
      fields: { title: { 'en-US': 'One' } },
    });
    await setEntryMetadata(ctx, scope, entry.id, { tags: [tag.id], concepts: [concept.id] });
    await publishEntry(ctx, scope, entry.id);
    const token: Principal = { spaceId: SPACE, kind: 'cda', scopes: [SCOPES.deliveryRead] };
    const read = await connect(deps, token);
    const limited = await connect(deps, {
      ...token,
      contentGrants: [{ contentTypeApiId: 'other', actions: ['read'] }],
    });
    for (const [term, slug, label, filters] of [
      ['tag', 'featured', 'Empfohlen', { locale: 'de' }],
      ['concept', 'cats', 'Cats', { scheme: scheme.id }],
    ] as const) {
      const item = { slug, label, count: 1, countsByContentType: { story: 1 } };
      expect((await read(`delivered_${term}s_list`, filters)).body).toMatchObject({
        items: [item],
      });
      expect((await read(`delivered_${term}_get`, { ...filters, slug })).body).toMatchObject(item);
      expect((await limited(`delivered_${term}_get`, { ...filters, slug })).body).toMatchObject({
        count: 0,
        countsByContentType: {},
      });
      expect((await read(`delivered_${term}_get`, { slug: 'missing' })).isError).toBe(true);
    }
    expect((await read('delivered_concepts_list', { scheme: 'elsewhere' })).body).toEqual({
      items: [],
    });
  });

  it('needs content:manage to change the vocabulary, and audits only the writes', async () => {
    const { deps } = await setup();
    const call = await connect(deps, reader);
    expect((await call('taxonomy_create_tag', { name: 'Nope' })).isError).toBe(true);
    expect((await call('taxonomy_list_tags')).isError).toBe(false);
    for (const tool of ['taxonomy_get_tag', 'taxonomy_get_concept', 'taxonomy_list_tags']) {
      expect(toolMutates(tool, {}, call.reads.has(tool)), tool).toBe(false);
    }
    for (const tool of ['taxonomy_update_tag', 'taxonomy_update_concept', 'taxonomy_repair']) {
      expect(toolMutates(tool, {}, call.reads.has(tool)), tool).toBe(true);
    }
  });
});
