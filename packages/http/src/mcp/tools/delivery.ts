import {
  deliveredSearch,
  getDeliveredAsset,
  getDeliveredConcept,
  getDeliveredTag,
  listDeliveredAssets,
  listDeliveredConcepts,
  listDeliveredRoutes,
  listDeliveredTags,
  MAX_PAGE_LIMIT,
  visibleSearchHits,
} from '@contentworker/application';
import { ASSET_KINDS, canAccessContentType, ForbiddenError, SCOPES } from '@contentworker/domain';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { deliveredEntries, deliveredEntry, MAX_INCLUDE_DEPTH } from '../../api/delivery-entries';
import { parseDeliveredAssetQuery } from '../../api/query';
import { ok, READ_ONLY, scopeArgs, scopeOf, type ToolContext, toolSchema } from './shared';

export function registerDeliveryTools(server: McpServer, t: ToolContext): void {
  const { ctx, principal, guard } = t;
  const readable = (type: string) => canAccessContentType(principal, 'read', type);
  const locale = z.string().optional();
  const termArgs = { locale, contentType: z.string().optional() };
  const termOptions = (args: { locale?: string; contentType?: string; scheme?: string }) => ({
    locale: args.locale,
    contentType: args.contentType,
    schemeId: args.scheme,
    readable,
  });
  server.registerTool(
    'delivered_search',
    {
      description:
        'Search the published entries and locales visible on Delivery. Defaults to hybrid search.',
      inputSchema: toolSchema('delivered_search', () =>
        z.object({
          query: z.string(),
          mode: z.enum(['lexical', 'semantic', 'hybrid']).optional(),
          topK: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
          ...scopeArgs,
        }),
      ),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.searchRead, scope);
      const hits = await deliveredSearch(t.rag, ctx, scope, args.query, {
        mode: args.mode,
        topK: args.topK,
      });
      return ok({ hits: await visibleSearchHits(ctx, scope, principal, hits) });
    },
  );

  server.registerTool(
    'delivered_routes_list',
    {
      description: 'List published URL patterns for readable content types.',
      inputSchema: toolSchema('delivered_routes_list', () => z.object({ ...scopeArgs })),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      const items = await listDeliveredRoutes(ctx, scope, { readable });
      return ok({ items, total: items.length });
    },
  );

  server.registerTool(
    'delivered_entries_list',
    {
      description:
        'List published entries with the Delivery query string, including content_type, filters, locale, order, select and include.',
      inputSchema: toolSchema('delivered_entries_list', () =>
        z.object({
          query: z.string().optional().describe('Example: content_type=article&limit=10&locale=de'),
          ...scopeArgs,
        }),
      ),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      return ok(await deliveredEntries(ctx, scope, principal, new URLSearchParams(args.query)));
    },
  );

  server.registerTool(
    'delivered_entry_get',
    {
      description:
        'Read a published entry by ID, with optional locale, reference depth and comma-separated field selection.',
      inputSchema: toolSchema('delivered_entry_get', () =>
        z.object({
          id: z.string(),
          locale,
          include: z.number().int().min(0).max(MAX_INCLUDE_DEPTH).optional(),
          select: z.string().optional(),
          ...scopeArgs,
        }),
      ),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      const params = new URLSearchParams();
      if (args.locale !== undefined) params.set('locale', args.locale);
      if (args.include !== undefined) params.set('include', String(args.include));
      if (args.select !== undefined) params.set('select', args.select);
      return ok(await deliveredEntry(ctx, scope, principal, args.id, params));
    },
  );

  server.registerTool(
    'delivered_assets_list',
    {
      description:
        'Page through published assets. Use folder root for unfiled assets and nextCursor as cursor.',
      inputSchema: toolSchema('delivered_assets_list', () =>
        z.object({
          locale,
          kind: z.enum(ASSET_KINDS).optional(),
          tag: z.string().optional(),
          folder: z.string().optional(),
          cursor: z.string().optional(),
          skip: z.number().int().nonnegative().optional(),
          limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
          ...scopeArgs,
        }),
      ),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      if (principal.contentGrants) return ok({ items: [], total: 0 });
      const query = parseDeliveredAssetQuery({
        kind: args.kind,
        tag: args.tag,
        folder: args.folder,
        cursor: args.cursor,
        skip: args.skip?.toString(),
        limit: args.limit?.toString(),
      });
      const page = await listDeliveredAssets(ctx, scope, query, { locale: args.locale });
      return ok({ ...page, total: page.items.length });
    },
  );

  server.registerTool(
    'delivered_asset_get',
    {
      description: 'Read one published asset with its public media URLs.',
      inputSchema: toolSchema('delivered_asset_get', () =>
        z.object({ id: z.string(), locale, ...scopeArgs }),
      ),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      if (principal.contentGrants)
        throw new ForbiddenError('assets (a key with content grants reads no assets)');
      return ok(await getDeliveredAsset(ctx, scope, args.id, { locale: args.locale }));
    },
  );

  server.registerTool(
    'delivered_tags_list',
    {
      description: 'List delivered tags with localized labels and published usage counts.',
      inputSchema: toolSchema('delivered_tags_list', () => z.object({ ...termArgs, ...scopeArgs })),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      return ok({ items: await listDeliveredTags(ctx, scope, termOptions(args)) });
    },
  );

  server.registerTool(
    'delivered_tag_get',
    {
      description: 'Read a delivered tag by slug with localized label and published usage counts.',
      inputSchema: toolSchema('delivered_tag_get', () =>
        z.object({ ...termArgs, slug: z.string().min(1), ...scopeArgs }),
      ),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      return ok(await getDeliveredTag(ctx, scope, args.slug, termOptions(args)));
    },
  );

  server.registerTool(
    'delivered_concepts_list',
    {
      description: 'List delivered concepts with localized labels and published usage counts.',
      inputSchema: toolSchema('delivered_concepts_list', () =>
        z.object({ ...termArgs, scheme: z.string().optional(), ...scopeArgs }),
      ),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      return ok({ items: await listDeliveredConcepts(ctx, scope, termOptions(args)) });
    },
  );

  server.registerTool(
    'delivered_concept_get',
    {
      description:
        'Read a delivered concept by slug with localized label and published usage counts.',
      inputSchema: toolSchema('delivered_concept_get', () =>
        z.object({
          ...termArgs,
          slug: z.string().min(1),
          scheme: z.string().optional(),
          ...scopeArgs,
        }),
      ),
      annotations: READ_ONLY,
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      return ok(await getDeliveredConcept(ctx, scope, args.slug, termOptions(args)));
    },
  );
}
