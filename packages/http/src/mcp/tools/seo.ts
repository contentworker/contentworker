import {
  deliveredSitemapFile,
  getContentType,
  getPreviewEntry,
  listDeliveredSitemap,
  MAX_SITEMAP_PAGE,
  setEntrySeo,
} from '@contentworker/application';
import {
  assertWritableFields,
  authorizeContent,
  deniedFieldsFor,
  maskDeniedFields,
  SCOPES,
  seoFieldOf,
} from '@contentworker/domain';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { renderSitemapXml, sitemapBase } from '../../api/sitemap-xml';
import { entrySeoShape } from '../../api/validation';
import { ok, scopeArgs, scopeOf, type ToolContext, toolSchema } from './shared';

export function registerSeoTools(server: McpServer, t: ToolContext): void {
  const { ctx, principal, guard } = t;
  // --- SEO metadata and the sitemap --------------------------------------
  server.registerTool(
    'entries_set_seo',
    {
      description:
        "Change one locale of an entry's SEO metadata (its content type's Seo field: title, " +
        'description, canonicalUrl, noindex, ogImage) and save a new draft version; publish to ' +
        'put it live. Parts left out keep their value; null clears one. Refused when the type has ' +
        'no Seo field (add a field of type Seo to it).',
      inputSchema: toolSchema('entries_set_seo', () =>
        z.object({ id: z.string(), ...entrySeoShape, ...scopeArgs }),
      ),
    },
    async (args) => {
      guard(SCOPES.contentWrite, scopeOf(args));
      const { space: _s, environment: _e, id, locale, ...patch } = args;
      // A field it may not read is never named in a refusal, only counted.
      let unreadable: readonly string[] = [];
      if (principal.contentGrants) {
        const entry = await getPreviewEntry(ctx, scopeOf(args), id);
        authorizeContent(principal, 'write', entry.contentType);
        const field = seoFieldOf(await getContentType(ctx, scopeOf(args), entry.contentType));
        if (field) assertWritableFields(principal, entry.contentType, { [field.apiId]: {} });
        unreadable = deniedFieldsFor(principal, entry.contentType);
      }
      const view = await setEntrySeo(ctx, scopeOf(args), id, patch, {
        ...(locale !== undefined ? { locale } : {}),
        unreadable,
      });
      // As the route does: the answer shows only the fields the caller may read.
      return ok({
        ...view,
        fields: maskDeniedFields(principal, view.entry.contentTypeApiId, view.fields),
      });
    },
  );

  const pageSchema = toolSchema('sitemap_list', () =>
    z.object({
      from: z.string().optional().describe('next from the previous page'),
      limit: z.number().int().min(1).max(MAX_SITEMAP_PAGE).optional(),
      base: z.string().optional().describe('The site URL for checking absolute canonical URLs'),
      ...scopeArgs,
    }),
  );
  const pageTool = {
    description:
      'List published sitemap entries with their paths per locale and lastmod. Pass next as from to continue.',
    inputSchema: pageSchema,
    annotations: { readOnlyHint: true },
  };
  const readPage = async (args: z.infer<typeof pageSchema>) =>
    ok(
      await listDeliveredSitemap(
        ctx,
        scopeOf(args),
        { from: args.from, limit: args.limit },
        { principal, ...(args.base !== undefined ? { site: sitemapBase(args.base) } : {}) },
      ),
    );

  server.registerTool('sitemap_list', pageTool, async (args) => {
    guard(SCOPES.previewRead, scopeOf(args));
    return readPage(args);
  });
  server.registerTool('delivered_sitemap_list', pageTool, async (args) => {
    guard(SCOPES.deliveryRead, scopeOf(args));
    return readPage(args);
  });
  server.registerTool(
    'delivered_sitemap_xml',
    {
      description:
        'Read the crawler XML sitemap or index for a site. Pass a page token from that index to read an individual file.',
      inputSchema: toolSchema('delivered_sitemap_xml', () =>
        z.object({
          base: z.string(),
          page: z.string().optional(),
          ...scopeArgs,
        }),
      ),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.deliveryRead, scope);
      const site = sitemapBase(args.base);
      const file = await deliveredSitemapFile(ctx, scope, args.page || undefined, {
        principal,
        site,
      });
      return { content: [{ type: 'text', text: renderSitemapXml(file, site.base) }] };
    },
  );
}
