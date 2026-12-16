import {
  AGENT_WORKFLOWS,
  ASSET_BULK_ACTION_NAMES,
  BULK_JOB_MAX_ITEMS,
  BULK_LIMIT,
  ENTRY_TRASH_MAX_ITEMS,
  MAX_ASSET_BULK_TAGS,
  MAX_ASSET_MOVE,
  MAX_PART_URLS,
  MAX_TRASH_RETENTION_DAYS,
  SCHEDULER_ALERT_MAX_RECIPIENTS,
} from '@contentworker/application';
import {
  AI_EDIT_SIZES,
  AI_PROJECT_CAPABILITIES,
  AI_PROJECT_DESCRIPTION_MAX,
  AI_PROJECT_INSTRUCTIONS_MAX,
  AI_PROJECT_MAX_PER_ENVIRONMENT,
  AI_PROJECT_MAX_REFERENCES,
  AI_PROJECT_NAME_MAX,
  AI_PROPOSAL_OUTCOMES,
  BLOCK_CATALOG_LIMITS,
  BLOCK_CONFIG_LIMITS,
  BLOCK_LOCK_LIMITS,
  BREAKPOINT_LIMITS,
  FIELD_GUIDANCE_LIMITS,
  MAX_ASSET_RIGHTS_TEXT,
  MAX_CANONICAL_URL_LENGTH,
  MAX_COLLECTION_CHANGE,
  MAX_COLLECTION_DESCRIPTION,
  MAX_COLLECTION_ITEMS,
  MAX_MENU_DESCRIPTION_LENGTH,
  MAX_MENU_HANDLE_LENGTH,
  MAX_MENU_ITEMS,
  MAX_MENU_NAME_LENGTH,
  MAX_MENUS,
  MAX_REDIRECT_IMPORT,
  MAX_REDIRECT_LENGTH,
  MAX_REDIRECT_NOTE_LENGTH,
  MAX_REDIRECTS,
  MAX_SEO_DESCRIPTION_LENGTH,
  MAX_SEO_TITLE_LENGTH,
  MAX_SHARE_PASSWORD,
  MAX_URL_PATTERN_LENGTH,
  MAX_VIEW_COLUMNS,
  MAX_VIEW_FILTERS,
  MAX_VIEW_NAME_LENGTH,
  MAX_VIEW_ORDER,
  MAX_ZIP_ASSETS,
  MIGRATION_CLUSTER_THRESHOLD,
  MIGRATION_DEFAULT_TOKEN_CAP,
  MIGRATION_MAX_GLOB_LENGTH,
  MIGRATION_MAX_GLOBS,
  MIGRATION_MAX_NAME_LENGTH,
  MIGRATION_MAX_PAGES,
  MIGRATION_MAX_TOKEN_CAP,
  MIGRATION_MAX_URL_LENGTH,
  MIGRATION_MIN_TOKEN_CAP,
  PLUGIN_SETTING_MAX_STRING,
  SPACE_ID_PATTERN,
  ValidationError,
} from '@contentworker/domain';
import { STARTERS } from '@contentworker/seed';
import type { Context } from 'hono';
import { z } from 'zod';
import * as aiProjectDocs from './docs/schemas/ai-projects';
import * as aiSettingsDocs from './docs/schemas/ai-settings';
import * as blockCatalogDocs from './docs/schemas/block-catalog';
import * as blockConfigDocs from './docs/schemas/block-config';
import * as blockLockDocs from './docs/schemas/block-locks';
import { blockPatchShape } from './docs/schemas/blocks';
import {
  contentTypeDetails,
  contentTypeLayout,
  contentTypePreview,
} from './docs/schemas/content-types';

/**
 * Parses a request JSON body against a zod schema, throwing a domain
 * ValidationError (→ 422) on mismatch so every route reports invalid input
 * uniformly instead of leaking a 500. Unknown keys are stripped by zod's default
 * object behaviour, which structurally prevents mass-assignment (a body field
 * can never override a value the handler sets itself).
 */
export async function parseBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  // Missing/invalid JSON coerces to {} so optional-body routes validate cleanly;
  // required fields then surface as normal validation issues.
  const raw = await c.req.json().catch(() => ({}));
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new ValidationError(
      result.error.issues.map((i) => ({
        field: i.path.length ? i.path.join('.') : '(body)',
        message: i.message,
      })),
    );
  }
  return result.data;
}

// ---- reusable primitives --------------------------------------------------

/** A stable identifier (apiId / id): non-empty, bounded. */
export const zId = z.string().min(1).max(128);
/** A short human string (names, labels). */
export const zShort = z.string().max(256);
/** A locale code. */
export const zLocale = z.string().min(2).max(35);

/**
 * A localized value map (`locale -> value`). Values are opaque here — the domain
 * validators enforce per-field-type semantics; this only bounds the shape.
 */
export const zLocalized = z.record(zLocale, z.unknown());
/** Entry field values: `apiId -> localized value`. */
export const zFieldValues = z.record(zId, zLocalized);
/** A bounded list of ids (bulk operations). */
export const zIdList = z.array(zId).max(1000);
/** A model tier. */
export const zTier = z.enum(['flagship', 'balanced', 'fast']);
/** Free-form prompt/prose text, bounded to keep prompts sane. */
export const zText = z.string().max(100_000);
/**
 * The AI project a call works in: an id, `null` for none, absent for the environment's default.
 * Whether it names a project here is the use-case's check (404).
 */
export const zProjectId = zId
  .nullable()
  .optional()
  .describe(
    'The AI project to work in (GET …/ai-projects): an id, null for none; absent, the ' +
      'environment’s default project, if one is set',
  );
/** A project id stored on an AI action or a schedule: checked on save (422 when unknown). */
export const zStoredProjectId = zId
  .nullable()
  .optional()
  .describe(
    'The AI project its runs take, in this environment (422 when there is none by that id); ' +
      'null or absent: the environment’s default at each run. One deleted since refuses the run',
  );

// ---- request schemas (one per mutating route) -----------------------------
// Deeply nested content (field values, content-type field arrays, workflow
// steps) is bounded here but validated for semantics by the domain layer, so
// these schemas stay at the "shape + bounds + strip unknown keys" altitude.

export const createSpaceBody = z.object({
  spaceId: z
    .string()
    .regex(SPACE_ID_PATTERN, 'letters, digits, ".", "_" or "-", starting with a letter or digit')
    .describe(
      '1–64 letters, digits, ".", "_" or "-", starting with a letter or digit; not versions, imports, plugins or dlq (reserved)',
    ),
  name: zShort,
  defaultLocale: zLocale,
  locales: z.array(zLocale).max(200).optional(),
  fallbacks: z.record(zLocale, zLocale.nullable()).optional(),
  environments: z.array(zId).max(100).optional(),
  starter: z
    .enum(STARTERS)
    .optional()
    .describe(
      '`sample` installs sample content into the first environment: a content model covering ' +
        'every field type, a few dozen entries, taxonomy, sample images and documents, and one ' +
        'open release. `empty` (the default) creates the space with nothing in it. ' +
        '`enterprise`, where the deployment offers it (GET /starters), adds a large demo ' +
        "brand's locales and installs its content in the background (`installing`).",
    ),
});
export const createEnvironmentBody = z.object({ id: zId, name: zShort.optional() });
export const setAliasBody = z.object({ targetEnvironmentId: zId });
export const mergeBody = z.object({
  source: zId,
  target: zId,
  contentTypes: z.array(zId).max(1000).optional(),
  entries: zIdList.optional(),
});
export const promotionBody = z.object({
  source: zId,
  target: zId,
  contentTypes: z.array(zId).max(1000).optional(),
  entries: zIdList.optional(),
  blocks: z
    .boolean()
    .optional()
    .describe(
      'Copy the block catalog and block config when they differ (default: only when contentTypes and entries are omitted)',
    ),
});
export const createApiKeyBody = z.object({
  kind: z.enum(['cma', 'cda', 'cpa']),
  name: zShort.optional(),
  scopes: z.array(z.string().max(64)).max(64).optional(),
  roleId: zId.optional(),
});
export const revokeConnectionBody = z.object({
  clientId: zId,
  // An identity string from the IdP, not an id — email-shaped, so sized generously.
  subject: z.string().min(1).max(320),
});
// The snapshot's inner shape is validated by the domain on replay; this only
// guards the envelope so a malformed body fails before any writing starts.
export const snapshotBody = z.object({
  snapshotVersion: z.number().int(),
  exportedAt: z.string().optional(),
  source: z.object({ spaceId: z.string(), environmentId: z.string() }).optional(),
  contentTypes: z.array(z.any()).max(1000),
  entries: z.array(z.any()).max(100_000),
  assets: z.array(z.any()).max(100_000).optional(),
  assetFolders: z.array(z.any()).max(10_000).optional(),
  assetCollections: z.array(z.any()).max(10_000).optional(),
  taxonomy: z
    .object({
      schemes: z.array(z.any()).max(1000),
      concepts: z.array(z.any()).max(10_000),
      tags: z.array(z.any()).max(10_000),
    })
    .optional(),
  workflows: z.array(z.any()).max(1000).optional(),
  redirects: z.array(z.any()).max(MAX_REDIRECTS).optional(),
  menus: z.array(z.any()).max(MAX_MENUS).optional(),
  // Checked by the domain on replay (lengths, personas, references), as a save checks them.
  aiProjects: z.array(z.any()).max(AI_PROJECT_MAX_PER_ENVIRONMENT).optional(),
  // Checked by the domain, as a push and a set check them: one that fails is left behind and
  // named in the report, not a refusal of the whole import.
  blockCatalog: z.object({}).loose().optional(),
  blockConfig: z.object({}).loose().optional(),
});

// Menu items are checked by the domain (shape, links, depth, attributes), which names each bad
// item by its path; here only that they are a bounded list of objects.
const menuItems = z
  .array(z.object({}).loose())
  .max(MAX_MENU_ITEMS)
  .describe(
    'The item tree: { id?, label?, link: { type: "entry", entryId } | { type: "term", termKind, termId } | { type: "url", url }, target?, attrs?, children? }',
  );
const menuFields = {
  handle: z
    .string()
    .min(1)
    .max(MAX_MENU_HANDLE_LENGTH)
    .describe('Lowercase letters and digits joined by - or _: main, footer-legal'),
  name: z.string().min(1).max(MAX_MENU_NAME_LENGTH),
  description: z.string().max(MAX_MENU_DESCRIPTION_LENGTH).nullable().optional(),
  items: menuItems.optional(),
};
export const menuBody = z.object(menuFields);
export const menuPatchBody = z
  .object(menuFields)
  .partial()
  .extend({
    revision: z
      .int()
      .min(1)
      .optional()
      .describe('The revision this change was made against: a menu saved since is a 409'),
  });
export const menuMoveBody = z.object({
  itemId: z.string().min(1),
  parentId: z.string().min(1).nullable().describe('The new parent, or null for the top level'),
  index: z.int().min(0).describe('Position among the new siblings; past the end appends'),
  revision: z.int().min(1).optional(),
});
// A saved view's query is checked by the domain with the live query's validators (strictly),
// which name each bad part (`query.where.or[1]`); here only its outline.
const savedViewQuery = z
  .object({
    filters: z
      .array(z.object({}).loose())
      .max(MAX_VIEW_FILTERS)
      .optional()
      .describe('Field predicates, ANDed: { field, op, value } as in an entries query'),
    where: z
      .unknown()
      .optional()
      .describe('AND/OR groups of predicates: {"or": [...]} or {"and": [...]}, nestable'),
    order: z
      .array(z.object({ field: z.string(), direction: z.enum(['asc', 'desc']) }))
      .max(MAX_VIEW_ORDER)
      .optional(),
    search: z.string().optional().describe('Full-text search over text fields'),
    extra: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Query keys this version does not apply, kept verbatim (a run reports them)'),
  })
  .loose()
  .describe('The structured query: never a query string');
const savedViewColumns = z
  .array(z.string())
  .max(MAX_VIEW_COLUMNS)
  .nullable()
  .optional()
  .describe(
    'Columns besides the display field, in order: sys.status, sys.updatedAt or field apiIds; null is the default',
  );
const savedViewVisibility = z
  .enum(['personal', 'shared'])
  .describe(
    'personal: yours alone. shared: everyone in the space who can read its type (content:manage)',
  );
export const savedViewBody = z.object({
  name: z.string().min(1).max(MAX_VIEW_NAME_LENGTH),
  contentTypeApiId: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe('The content type whose entries it lists; absent or null for every type'),
  visibility: savedViewVisibility.optional(),
  query: savedViewQuery.optional(),
  columns: savedViewColumns,
});
export const savedViewPatchBody = z.object({
  name: z.string().min(1).max(MAX_VIEW_NAME_LENGTH).optional(),
  visibility: savedViewVisibility.optional(),
  query: savedViewQuery.optional().describe('Replaces the whole query'),
  columns: savedViewColumns,
  revision: z
    .int()
    .min(1)
    .optional()
    .describe('The revision this change was made against: a view saved since is a 409'),
});
const redirectFields = {
  source: z
    .string()
    .min(1)
    .max(MAX_REDIRECT_LENGTH)
    .describe('A path: /old, /blog/[slug], /docs/[...rest]'),
  destination: z
    .string()
    .min(1)
    .max(MAX_REDIRECT_LENGTH)
    .describe('A path or an https:// URL; [slug] and [...rest] insert the captures'),
  status: z
    .union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)])
    .optional()
    .describe('Default 301'),
  locale: z.string().max(35).nullable().optional().describe('One locale only; null for every'),
  enabled: z.boolean().optional().describe('Default true'),
  note: z.string().max(MAX_REDIRECT_NOTE_LENGTH).nullable().optional(),
};
export const redirectBody = z.object(redirectFields);
export const redirectPatchBody = z.object(redirectFields).partial();
export const redirectImportBody = z.object({
  format: z.enum(['csv', 'json']),
  data: z
    .union([z.string().max(1_000_000), z.array(z.object({}).loose()).max(MAX_REDIRECT_IMPORT)])
    .describe(
      'CSV text with a header row (source, destination, status, locale, enabled, note), or a ' +
        'JSON array of redirects',
    ),
  dryRun: z.boolean().optional().describe('Check and report without writing'),
});
// --- site migrations ------------------------------------------------------
// The envelope only: the domain checks the source (globs start with "/", no credentials in the
// URL) and the outbound guard screens its host, naming each field it refuses.
export const migrationSourceBody = z.object({
  kind: z.enum(['sitemap', 'crawl']).describe('Where pages come from: a sitemap, or a link crawl'),
  url: z
    .string()
    .max(MIGRATION_MAX_URL_LENGTH)
    .describe(
      'sitemap: the sitemap (or index) URL, or the site origin (robots.txt Sitemap lines, then ' +
        '/sitemap.xml). crawl: the start page. Every page the run takes shares its origin.',
    ),
  include: z
    .array(z.string().max(MIGRATION_MAX_GLOB_LENGTH))
    .max(MIGRATION_MAX_GLOBS)
    .optional()
    .describe('Path globs a page must match one of (`*` in a segment, `**` across); empty, all'),
  exclude: z
    .array(z.string().max(MIGRATION_MAX_GLOB_LENGTH))
    .max(MIGRATION_MAX_GLOBS)
    .optional()
    .describe('Path globs that leave a page out, over include'),
  maxPages: z
    .number()
    .int()
    .min(1)
    .max(MIGRATION_MAX_PAGES)
    .optional()
    .describe('Most pages the run takes (default 500)'),
});
const TOKEN_CAP_RANGE = `must be a whole number from ${MIGRATION_MIN_TOKEN_CAP.toLocaleString('en-US')} to ${MIGRATION_MAX_TOKEN_CAP.toLocaleString('en-US')}`;

export const migrationRunBody = z.object({
  name: z.string().max(MIGRATION_MAX_NAME_LENGTH).optional().describe('Default: the source host'),
  threshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Score a page needs to count as validated (default 0.8)'),
  source: migrationSourceBody,
  agentTokenCap: z
    .number(TOKEN_CAP_RANGE)
    .int(TOKEN_CAP_RANGE)
    .min(MIGRATION_MIN_TOKEN_CAP, TOKEN_CAP_RANGE)
    .max(MIGRATION_MAX_TOKEN_CAP, TOKEN_CAP_RANGE)
    .optional()
    .describe(
      'Tokens its authoring agents’ model calls may take in all, when it is run in the background ' +
        `(default ${MIGRATION_DEFAULT_TOKEN_CAP}); it can't be changed afterwards`,
    ),
});
/**
 * Pages one API request or MCP call fetches at most, and by default. A batch's pages are held in
 * memory together (up to 5 MB each) inside the request's isolate, so a request takes fewer than a
 * background step may.
 */
export const MIGRATION_FETCH_REQUEST_MAX = 10;
export const migrationFetchBody = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(MIGRATION_FETCH_REQUEST_MAX)
    .optional()
    .describe(`Pages this batch fetches (default and most: ${MIGRATION_FETCH_REQUEST_MAX})`),
});
export const migrationClusterBody = z.object({
  threshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe(
      `Structural similarity at which a page joins a template (default ${MIGRATION_CLUSTER_THRESHOLD})`,
    ),
});

export const cloneBody = z.object({
  targetSpaceId: zId.optional(),
  targetEnvironmentId: zId,
  publish: z.boolean().optional(),
});
// The manifest's inner shape is validated by the domain, which rejects rather
// than repairs — this only guards the envelope and bounds the bundle size.
/** A plugin operation's input: a JSON object, checked against the operation's own schema. */
export const appOperationInputBody = z.record(z.string(), z.unknown());

export const installPluginBody = z.object({
  manifest: z.object({}).loose(),
  bundle: z.string().min(1).max(2_000_000),
  approvedCapabilities: z.array(z.string().max(64)).max(32),
});
export const pluginEnabledBody = z.object({ enabled: z.boolean() });
// Each value's type is checked against the manifest's field by the domain; this
// bounds the envelope. `null` clears a setting; a key left out keeps its value.
export const pluginSettingsBody = z.object({
  values: z
    .record(
      z.string().max(64),
      z.union([z.string().max(PLUGIN_SETTING_MAX_STRING), z.number(), z.boolean(), z.null()]),
    )
    .refine((v) => Object.keys(v).length <= 50, 'At most 50 settings'),
  expectedVersion: z.number().int().min(0).optional(),
});
export const pluginCapabilitiesBody = z.object({
  approvedCapabilities: z.array(z.string().max(64)).max(32),
});
const zSha256 = z.string().regex(/^[a-fA-F0-9]{64}$/, 'must be a hex SHA-256');
export const installPluginFromUrlBody = z.object({
  packageUrl: z.string().url().max(2048),
  expectedChecksum: zSha256.optional(),
  expectedId: z.string().max(128).optional(),
  expectedVersion: z.string().max(64).optional(),
  approvedCapabilities: z.array(z.string().max(64)).max(32),
  minimumReleaseAgeHours: z.number().int().min(0).max(8760).optional(),
});
export const upgradePluginFromUrlBody = installPluginFromUrlBody.partial({
  approvedCapabilities: true,
});
export const inspectPluginBody = installPluginFromUrlBody.omit({ approvedCapabilities: true });
export const importBody = z.object({
  source: z.string().min(1).max(64),
  // Bounded by the app's own body limit long before this; the cap is here so a
  // non-HTTP caller gets the same answer.
  payload: z.string().min(1).max(20_000_000),
  mapping: z.object({
    contentTypeApiId: zId,
    fields: z.record(zId, z.string().max(256)),
    identityField: zId.optional(),
    locale: zLocale.optional(),
  }),
  sourceOptions: z.record(z.string().max(64), z.unknown()).optional(),
  conflicts: z.enum(['skip', 'update', 'fail']).optional(),
});
export const spaceExportImportBody = z.object({
  // The export file's text; bounded by the app's own body limit long before this.
  payload: z.string().min(1).max(20_000_000),
  publish: z.boolean().optional(),
  addLocales: z.boolean().optional(),
});
export const createPatBody = z.object({
  name: zShort,
  scopes: z.array(z.string().max(64)).min(1).max(64),
  // Capped at a year: a token with no expiry at all is opt-in by omission, but
  // an absurd finite lifetime is more likely a typo than an intention.
  expiresInDays: z.number().int().min(1).max(365).optional(),
});
const contentGrant = z.object({
  contentTypeApiId: z.string().max(128),
  actions: z.array(z.enum(['read', 'write', 'publish', 'lock'])).max(4),
  // `delete` comes with write or publish and `unpublish` with publish; naming one here withholds it.
  deniedActions: z
    .array(z.enum(['delete', 'unpublish']))
    .max(2)
    .optional(),
  deniedFields: z.array(zId).max(500).optional(),
  readOnlyFields: z.array(zId).max(500).optional(),
});
export const roleBody = z.object({
  name: zShort,
  description: zShort.optional(),
  scopes: z.array(z.string().max(64)).max(64),
  contentGrants: z.array(contentGrant).max(500).optional(),
});
/** A role replaced whole, optionally held to the version it was edited from. */
export const roleUpdateBody = roleBody.extend({
  expectedVersion: z
    .int()
    .min(1)
    .optional()
    .describe('The version the role was edited from; another is a 409. Absent: saved over any'),
});
// The deep field shape (nested fields, validations, options, messages, guidance and rules) is
// validated by the domain at every depth. The guidance keys are named here so the request
// documents them, without caps or types: a revision may carry a value stored before guidance was
// checked, which the domain lets through unchanged, so refusing it here would lock the type.
const guidanceText = (what: string, max: number) =>
  z.unknown().optional().describe(`${what} (text, at most ${max} characters)`);
const fieldDef = z
  .object({
    help: guidanceText(
      'How to fill the field: shown under the input and given to a model',
      FIELD_GUIDANCE_LIMITS.help,
    ),
    placeholder: guidanceText(
      'An example shown in the empty input; never stored',
      FIELD_GUIDANCE_LIMITS.placeholder,
    ),
    description: guidanceText(
      'What the field means, for agents and API readers',
      FIELD_GUIDANCE_LIMITS.description,
    ),
    rules: z
      .unknown()
      .optional()
      .describe(
        'Hide or disable the field while a sibling matches: ' +
          '[{ action: hide|disable, when: { field, operator: eq|ne|in|empty|notEmpty|gt|lt, value? } }]',
      ),
    format: z
      .unknown()
      .optional()
      .describe('Date: date (YYYY-MM-DD), datetime (YYYY-MM-DDThh:mm) or time (hh:mm)'),
  })
  .loose();
// Left out keeps a value on a revision; null clears it. Checked by the domain, which also lets a
// value stored as it stands through.
const detail = <T extends z.ZodType>(schema: T) => schema.nullable().optional();
export const contentTypeBody = z.object({
  apiId: zId,
  name: zShort,
  displayField: zId,
  group: detail(contentTypeDetails.group),
  description: detail(contentTypeDetails.description),
  icon: detail(contentTypeDetails.icon).describe(
    'A kebab-case icon name the admin draws beside the type, e.g. newspaper. Left out, a new ' +
      'type takes the one its name suggests; null creates it with none (and clears it on a revision)',
  ),
  agentInstructions: detail(contentTypeDetails.agentInstructions),
  layout: detail(contentTypeLayout),
  preview: detail(contentTypePreview),
  fields: z.array(fieldDef).max(500),
  urlPattern: z
    .string()
    .max(MAX_URL_PATTERN_LENGTH)
    .nullable()
    .optional()
    .describe(
      'Where its entries live on the site, e.g. /blog/{slug} ({id}, {locale} or a Slug field). ' +
        'A publish that changes the slug redirects the old path. null clears it.',
    ),
  singleton: z
    .boolean()
    .optional()
    .describe(
      'Holds at most one entry (site settings, a home page), served at GET …/singletons/:apiId. ' +
        'Turning it on is refused while the type has more than one entry. Left out, unchanged.',
    ),
  expectedVersion: z
    .int()
    .min(0)
    .optional()
    .describe(
      'The version the definition was edited from (0: read as not existing, so create only). ' +
        'Another is a 409 naming the stored `version`, and nothing is saved. Left out, the save ' +
        'goes over whatever is stored.',
    ),
});
/** A content type's copy: its new apiId and name. */
export const cloneContentTypeBody = z.object({ apiId: zId, name: zShort });

// --- site migration authoring ----------------------------------------------
/** Sample pages one try runs at most: each is a sandboxed script run inside the request. */
export const MIGRATION_TRY_REQUEST_MAX = 5;
/**
 * Pages one API request or MCP call transforms or loads at most, and by default: each runs a
 * script, or brings in assets, inside the request. A run's whole site goes through `…/start`.
 */
export const MIGRATION_TRANSFORM_REQUEST_MAX = 10;
export const MIGRATION_LOAD_REQUEST_MAX = 10;
/** Pages one request relinks or publishes at most: D1 work only, but still one request's. */
export const MIGRATION_RELINK_REQUEST_MAX = 50;
export const MIGRATION_PUBLISH_REQUEST_MAX = 50;
/** The largest import script a request carries, in characters (the use-case caps its UTF-8 bytes). */
const MIGRATION_SCRIPT_MAX = 256 * 1024;
const migrationCursor = z.string().max(200).optional().describe('`next` from the call before');
const importScript = z
  .string()
  .min(1)
  .max(MIGRATION_SCRIPT_MAX)
  .describe(
    'The script as text: an ES module whose default export (or `transform`) takes (page, ctx) ' +
      'and returns { fields, blocks, assets, links }. At most 256 KiB.',
  );
// The model as a content type is written, without the version (the approval holds that) and with
// what only a person decides (preview, agent instructions, layout, field help) dropped by the domain.
export const migrationProposalBody = z.object({
  model: contentTypeBody.omit({ expectedVersion: true }),
});
export const migrationScriptBody = z.object({ script: importScript });
export const migrationTryBody = z.object({
  script: importScript.optional().describe('A script to try instead of the stored one; not stored'),
  pageIds: z
    .array(z.string().max(100))
    .max(MIGRATION_TRY_REQUEST_MAX)
    .optional()
    .describe(`Pages of the template, at most ${MIGRATION_TRY_REQUEST_MAX}; absent, its samples`),
});
export const migrationApproveBody = z.object({
  reviewed: z
    .string()
    .length(64)
    .describe('The `reviewDigest` of the template as you read it; a changed template is a 409'),
});
export const migrationReopenBody = z.object({
  reviewed: z
    .string()
    .length(64)
    .describe('The `reviewDigest` of the approved template as you read it; another is a 409'),
});
export const migrationTransformBody = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(MIGRATION_TRANSFORM_REQUEST_MAX)
    .optional()
    .describe(`Pages this call reads (default and most: ${MIGRATION_TRANSFORM_REQUEST_MAX})`),
  after: migrationCursor,
});
export const migrationLoadBody = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(MIGRATION_LOAD_REQUEST_MAX)
    .optional()
    .describe(`Pages this call loads (default and most: ${MIGRATION_LOAD_REQUEST_MAX})`),
  includeNeedsFix: z
    .boolean()
    .optional()
    .describe('Load pages scored below the threshold too, after the validated ones'),
});
export const migrationRelinkBody = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(MIGRATION_RELINK_REQUEST_MAX)
    .optional()
    .describe(`Pages this call reads (default and most: ${MIGRATION_RELINK_REQUEST_MAX})`),
  after: migrationCursor,
});
export const migrationRedirectsBody = z.object({
  template: z.string().max(100).optional().describe('Only this template’s pages; absent, all'),
});
const publishTarget = {
  viaRelease: z
    .boolean()
    .optional()
    .describe('Add the entries to a release instead of publishing them (needs content:write)'),
  releaseId: z.string().max(100).optional().describe('An open release to add to (viaRelease)'),
  releaseTitle: z
    .string()
    .max(200)
    .optional()
    .describe('A new release’s title (viaRelease, no releaseId)'),
};
export const migrationPublishBody = z.object({
  template: z.string().max(100).optional().describe('Only this template’s pages; absent, all'),
  ...publishTarget,
  limit: z
    .number()
    .int()
    .min(1)
    .max(MIGRATION_PUBLISH_REQUEST_MAX)
    .optional()
    .describe(
      `Publishing: pages this call publishes (default and most: ${MIGRATION_PUBLISH_REQUEST_MAX})`,
    ),
  after: migrationCursor,
});
export const migrationPublishApprovalBody = z.object(publishTarget);

export const contentTypePreviewBody = z.object({
  urlTemplate: contentTypePreview.shape.urlTemplate
    .nullable()
    .describe('The preview URL template (see `preview` on a content type), or null to clear it'),
});
export const connectFrontendBody = z.object({
  name: z
    .string()
    .max(100)
    .optional()
    .describe('Names the keys: `<name> (delivery)`, `<name> (preview)`. Default `Frontend`'),
  roleId: zId
    .optional()
    .describe(
      'Bind the Delivery key to this role, to narrow what it reads; the role may hold only ' +
        '`delivery:read` and `search:read` (422 otherwise)',
    ),
  previewRoleId: zId
    .optional()
    .describe('The same for the Preview key; its role may also hold `preview:read`'),
  preview: z
    .boolean()
    .optional()
    .describe('Also mint a Content Preview API key, for a frontend’s draft mode'),
});
export const createEntryBody = z.object({
  contentTypeApiId: zId,
  fields: zFieldValues.optional(),
});
export const draftEntryBody = z.object({
  contentTypeApiId: zId,
  prompt: zText,
  tier: zTier.optional(),
  projectId: zProjectId,
});
export const canvasBody = z.object({
  contentTypeApiId: zId,
  prose: zText,
  tier: zTier.optional(),
  projectId: zProjectId,
});
export const previewLinkBody = z.object({
  ttlHours: z.number().positive().max(8760).optional(),
  previewBaseUrl: z.string().url().max(2048).optional(),
  locale: z
    .string()
    .min(1)
    .max(35)
    .optional()
    .describe('The locale frontendUrl is filled in; the space’s default if absent'),
});
export const updateEntryBody = z.object({
  fields: zFieldValues,
  expectedVersion: z
    .int()
    .min(1)
    .optional()
    .describe('The currentVersion the edit was made from; a newer one is a 409 and nothing saves'),
});
/**
 * A dry run of a save: `contentTypeApiId` judges the fields as a new entry, `entryId` as a new
 * version of that entry.
 */
// A move in a type's manual order: right after one entry (null: first), or right before one
// (null: last). Exactly one of the two.
export const moveEntryBody = z.union([
  z.strictObject({ after: zId.nullable() }),
  z.strictObject({ before: zId.nullable() }),
]);
export const validateEntryBody = z
  .object({
    contentTypeApiId: zId.optional().describe('Validate as a new entry of this content type'),
    entryId: zId.optional().describe('Validate as a new version of this entry'),
    fields: zFieldValues.optional(),
  })
  .refine((b) => (b.contentTypeApiId === undefined) !== (b.entryId === undefined), {
    message: 'Give contentTypeApiId (a new entry) or entryId (a new version), not both',
  });
/**
 * A change to one locale of an entry's SEO metadata (its type's Seo field): a part left out keeps
 * its value, null clears it. Shared with the MCP tool, so both take the same change.
 */
export const entrySeoShape = {
  locale: zLocale
    .optional()
    .describe(
      'The locale to change (default: the default locale); only a localized Seo field takes another',
    ),
  title: z.string().max(MAX_SEO_TITLE_LENGTH).nullable().optional().describe('Page title'),
  description: z
    .string()
    .max(MAX_SEO_DESCRIPTION_LENGTH)
    .nullable()
    .optional()
    .describe('Meta description'),
  canonicalUrl: z
    .string()
    .max(MAX_CANONICAL_URL_LENGTH)
    .nullable()
    .optional()
    .describe(
      'Where the canonical copy lives when not here: a site path or an absolute http(s) URL',
    ),
  noindex: z
    .boolean()
    .nullable()
    .optional()
    .describe('Keep the page out of search results and the sitemap'),
  ogImage: z
    .object({ id: z.string().min(1), linkType: z.literal('Asset') })
    .nullable()
    .optional()
    .describe('Social sharing image: { id, linkType: "Asset" }'),
};
export const entrySeoBody = z.object(entrySeoShape);
/** A key-addressed patch of an entry's blocks fields (`patchEntryBlocks`). */
export const blockPatchBody = z.object(blockPatchShape);
/**
 * A dry run of one (`checkEntryBlocks`). The entry is named in the body, as `…/entries/validate`
 * names it, so the audit row of a check that wrote nothing is never read as the entry's activity.
 */
export const blockPatchCheckBody = z.object({ entryId: zId, ...blockPatchShape });
/**
 * Blocks composed for one place (`generateBlocks`): an entry's field or a slot of one of its
 * blocks, or a new entry's field. Shared with the MCP tool, so both take the same request.
 */
export const generateBlocksShape = {
  field: zId.describe('A top-level blocks field of the type'),
  prompt: zText.describe('What to compose, as you would ask an editor'),
  entryId: zId
    .optional()
    .describe('The entry to add blocks to (or contentTypeApiId for a new one)'),
  contentTypeApiId: zId
    .optional()
    .describe('A new entry of this type: answers the field to create it with'),
  parent: z
    .object({
      key: z.string().min(1).max(128).describe('The _key of the block whose slot to fill'),
      slot: zId.describe('The slot (a blocks field of that block)'),
    })
    .optional()
    .describe('A slot of one of the entry’s blocks; absent, the field’s top level'),
  locale: zLocale.optional().describe('The locale to compose for (default: the default locale)'),
  tier: zTier.optional().describe("Model tier (default: the space's layout tier, else flagship)"),
  projectId: zProjectId,
};
export const generateBlocksBody = z
  .object(generateBlocksShape)
  .refine((b) => (b.entryId === undefined) !== (b.contentTypeApiId === undefined), {
    message: 'Give entryId (an entry’s blocks) or contentTypeApiId (a new entry), not both',
  });
export const translateBody = z.object({
  targetLocale: zLocale,
  sourceLocale: zLocale.optional(),
  apply: z.boolean().optional(),
  tier: zTier.optional(),
  projectId: zProjectId.describe(
    'The AI project: its instructions (terminology) and reader persona only, never its writer ' +
      'or references. An id, null for none; absent, the environment’s default',
  ),
});
export const summarizeBody = z.object({
  locale: zLocale.optional(),
  maxWords: z.number().int().positive().max(10_000).optional(),
  targetField: zId.optional(),
  apply: z.boolean().optional(),
  tier: zTier.optional(),
  projectId: zProjectId,
});
export const autofillBody = z.object({
  field: zId,
  locale: zLocale.optional(),
  instructions: zText.optional(),
  apply: z.boolean().optional(),
  tier: zTier.optional(),
  projectId: zProjectId,
});
export const tierOnlyBody = z.object({ apply: z.boolean().optional(), tier: zTier.optional() });
export const applyTagsBody = z.object({
  tagIds: z.array(zId).max(1000).optional(),
  newTags: z.array(zShort).max(100).optional(),
});
export const createFunctionBody = z.object({
  name: zShort,
  eventPattern: z.string().max(256),
  url: z.string().max(2048),
  active: z.boolean().optional(),
});
export const appExtensionBody = z.object({
  name: zShort,
  target: z.enum(['field-editor', 'sidebar']),
  entryUrl: z.string().max(2048),
  fieldTypes: z.array(z.string().max(64)).max(64).optional(),
  active: z.boolean().optional(),
});
export const bulkEntriesBody = z.object({
  items: z
    .array(createEntryBody.extend({ fields: zFieldValues.default({}) }))
    .min(1)
    .max(BULK_LIMIT),
});
export const idsBody = z.object({ ids: zIdList.optional() });
// Durable bulk jobs accept far larger id sets than the synchronous bulk
// routes (the practical ceiling is the request body limit, then chunked
// server-side); the shared application cap keeps both surfaces in lockstep.
export const bulkJobBody = z.object({
  action: z.enum(['publish', 'unpublish', 'trash', 'restore', 'purge']),
  entryIds: z.array(zId).min(1).max(BULK_JOB_MAX_ITEMS),
});
// A bulk field edit: field apiId → locale → value (null clears that locale), on one type's
// entries. Each value is validated when its entry is saved, as an edit's is.
export const setFieldsJobBody = z.object({
  contentTypeApiId: zId,
  entryIds: z.array(zId).min(1).max(ENTRY_TRASH_MAX_ITEMS),
  fields: z
    .record(zId, z.record(z.string().min(1).max(64), z.unknown()))
    .describe('Field apiId → locale → value; null clears that locale'),
});
export const auditBody = z.object({
  createTasks: z.boolean().optional(),
  taskSeverity: z.enum(['error', 'warning', 'info']).optional(),
  assignee: zShort.optional(),
  tier: zTier.optional(),
  projectId: zProjectId,
});
export const reindexBody = z.object({ contentTypeApiId: zId.optional() });
export const createAssetBody = z.object({
  fileName: z.string().min(1).max(1024),
  contentType: z.string().min(1).max(256),
  title: zLocalized.optional(),
  description: zLocalized.optional(),
  folderId: zId.optional().describe('File it in this folder (absent: the library root)'),
});
export const createAssetFromUrlBody = z.object({
  url: z
    .string()
    .min(1)
    .max(2048)
    .describe('A public http(s) URL answering 200 with the file; redirects are not followed'),
  fileName: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("The stored file name (absent: the URL path's last segment)"),
  title: z.string().max(1024).optional(),
  alt: z.string().max(1024).optional().describe('Alt text, kept as given'),
  locale: zLocale.optional().describe("The locale of title and alt (absent: the space's default)"),
  folderId: zId.optional().describe('File it in this folder (absent: the library root)'),
});
export const moveAssetsBody = z.object({
  ids: z.array(zId).min(1).max(MAX_ASSET_MOVE),
  folderId: zId.nullable().describe('The folder to file them in; null takes them to the root'),
});
export const replaceAssetFileBody = z.object({
  fileName: z.string().min(1).max(1024),
  contentType: z.string().min(1).max(256),
});
export const replaceAssetFileUploadBody = replaceAssetFileBody.extend({
  size: z.int().min(1).describe('The new file’s exact length in bytes'),
});
export const commitAssetFileBody = z.object({
  version: z.int().min(2).describe('commit.version from the replace response'),
  fileName: z.string().min(1).max(1024),
  contentType: z.string().min(1).max(256),
  attempt: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('commit.attempt from the replace response: the upload’s own key'),
});
const rightsText = z.string().max(MAX_ASSET_RIGHTS_TEXT).nullable().optional();
const rightsInstant = z
  .string()
  .max(64)
  .nullable()
  .optional()
  .describe('ISO-8601 date and time with a zone; null or absent: none');
export const assetRightsBody = z.object({
  license: rightsText,
  credit: rightsText,
  expiresAt: rightsInstant,
  embargoUntil: rightsInstant,
});
export const assetBulkBody = z.object({
  action: z.enum(ASSET_BULK_ACTION_NAMES as unknown as [string, ...string[]]),
  ids: z.array(zId).min(1).max(BULK_JOB_MAX_ITEMS),
  folderId: zId.nullable().optional().describe('move: the folder (null: the root)'),
  addTags: z.array(zId).max(MAX_ASSET_BULK_TAGS).optional().describe('tag: tag ids to add'),
  removeTags: z.array(zId).max(MAX_ASSET_BULK_TAGS).optional().describe('tag: tag ids to remove'),
});
export const assetReindexBody = z.object({
  all: z
    .boolean()
    .optional()
    .describe(
      'Every asset with a file; by default only those never ingested or whose ingest failed',
    ),
});
export const assetCollectionBody = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(MAX_COLLECTION_DESCRIPTION).optional(),
});
export const assetCollectionPatchBody = z.object({
  name: z.string().min(1).max(128).optional(),
  description: z
    .string()
    .max(MAX_COLLECTION_DESCRIPTION)
    .optional()
    .describe('An empty string clears it'),
});
export const collectionAssetIdsBody = z.object({
  assetIds: z.array(zId).min(1).max(MAX_COLLECTION_CHANGE),
});
export const collectionOrderBody = z.object({
  assetIds: z
    .array(zId)
    .min(1)
    .max(MAX_COLLECTION_ITEMS)
    .describe('Members to put first, in this order (the whole order: up to 1,000)'),
});
export const shareLinkBody = z.object({
  targetType: z.enum(['asset', 'collection']),
  targetId: zId,
  expiresAt: z.iso.datetime({ offset: true }).describe('5 minutes to 90 days from now'),
  allowDownload: z.boolean().optional(),
  password: z
    .string()
    .min(8)
    .max(MAX_SHARE_PASSWORD)
    .optional()
    .describe('Asked for before the page opens; hashed, never stored or returned'),
});
export const multipartUploadBody = z.object({
  fileName: z.string().min(1).max(1024),
  contentType: z.string().min(1).max(256),
  size: z.int().min(1).describe('The file’s exact length in bytes'),
  title: zLocalized.optional(),
  description: zLocalized.optional(),
  folderId: zId.optional().describe('File it in this folder (absent: the library root)'),
});
export const uploadPartsBody = z.object({
  partNumbers: z.array(z.int().min(1).max(10_000)).min(1).max(MAX_PART_URLS),
});
export const completeUploadBody = z.object({
  parts: z
    .array(z.object({ partNumber: z.int().min(1).max(10_000), etag: z.string().min(1).max(256) }))
    .min(1)
    .max(10_000),
});
export const assetZipBody = z
  .object({
    assetIds: z.array(zId).min(1).max(MAX_ZIP_ASSETS).optional(),
    collectionId: zId.optional(),
    name: z.string().max(100).optional().describe('The archive’s name (.zip is added)'),
  })
  .refine((b) => (b.assetIds === undefined) !== (b.collectionId === undefined), {
    message: 'Give assetIds or collectionId, not both',
  });
export const assetFolderBody = z.object({
  name: z.string().min(1).max(128),
  parentId: zId.nullable().optional().describe('The folder to create it in (absent: the root)'),
});
export const assetFolderPatchBody = z.object({
  name: z.string().min(1).max(128).optional(),
  parentId: zId.nullable().optional().describe('Move it here; null moves it to the root'),
});
const renditionSpec = {
  width: z.int().min(1).max(4096).optional(),
  height: z.int().min(1).max(4096).optional(),
  fit: z.enum(['clip', 'crop', 'fill', 'max', 'scale']).optional(),
  format: z.enum(['auto', 'jpg', 'png', 'webp', 'avif']).optional(),
  quality: z.int().min(1).max(100).optional(),
};
export const assetRenditionBody = z.object({
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
    .describe('Lowercase letters, digits and dashes; its URL segment is r-<name>'),
  ...renditionSpec,
});
export const assetRenditionPatchBody = z.object(renditionSpec);
export const createVideoAssetBody = z.object({
  fileName: z.string().min(1).max(1024),
  contentType: z.string().min(1).max(256),
  title: zLocalized.optional(),
  description: zLocalized.optional(),
  maxDurationSeconds: z.int().positive().optional(),
});
/** A media URL to resolve into an `embed` node's data; the domain decides which URLs are allowed. */
export const resolveEmbedBody = z.object({
  url: z.string().min(1).max(2048).describe('https URL of the media page (a video, post or track)'),
});
/**
 * An asset metadata patch: the keys sent change, the rest are kept. One shape for the REST body
 * and MCP's `asset_set_metadata`, so neither surface takes what the other refuses. Unknown keys
 * are stripped.
 */
export const assetMetadataPatchShape = {
  altText: z.record(zLocale, z.string()).optional().describe('Alt text per locale'),
  tags: z.array(zId).optional().describe('Taxonomy tag ids (the whole set)'),
  focalPoint: z
    .object({ x: z.number(), y: z.number() })
    .optional()
    .describe('0..1 on each axis; crops are anchored here'),
  fields: z.record(z.string(), z.unknown()).optional().describe('Free-form custom values'),
};
export const assetMetadataBody = z.object(assetMetadataPatchShape);
export const altTextBody = z.object({
  locale: zLocale.optional(),
  context: zText.optional(),
  apply: z.boolean().optional(),
  tier: zTier.optional(),
});
export const createAiActionBody = z.object({
  name: zShort,
  description: zShort.optional(),
  promptTemplate: zText,
  targetField: zId.optional(),
  tier: zTier.optional(),
  projectId: zStoredProjectId,
});
export const runAiActionBody = z.object({
  variables: z.record(z.string().max(128), z.string().max(10_000)).optional(),
  entryId: zId.optional(),
  locale: zLocale.optional(),
  apply: z.boolean().optional(),
  projectId: zProjectId.describe(
    'The AI project for this run: an id, null for none; absent, the action’s own (or, when it ' +
      'names none, the environment’s default)',
  ),
});
export const webhookBody = z.object({
  url: z.string().max(2048),
  topics: z.array(z.string().max(64)).max(64),
  secret: z.string().min(1).max(512),
  active: z.boolean().optional(),
  headers: z.record(z.string().max(128), z.string().max(2048)).optional(),
  allEnvironments: z
    .boolean()
    .optional()
    .describe(
      "true: receive every environment's events. Otherwise only the events of the environment " +
        'in the path; under an alias the hook is space-wide and false is refused. On update, ' +
        "false scopes the hook to the path's environment and omitting it keeps the current scope.",
    ),
});
export const updateWebhookBody = webhookBody.partial();
export const createReleaseBody = z.object({ title: zShort, description: zShort.optional() });
export const releaseItemBody = z.object({
  entityId: zId,
  action: z.enum(['publish', 'unpublish']).optional(),
});
export const scheduleBody = z.object({
  action: z.enum(['publish', 'unpublish']),
  // Capitalized, as the domain, the MCP tool and the admin spell them; lowercase is accepted too.
  entityType: z
    .enum(['Entry', 'Release', 'entry', 'release'])
    .transform((t) => (t === 'entry' || t === 'Entry' ? 'Entry' : 'Release')),
  entityId: zId,
  scheduledFor: z.string().min(1).max(64),
});
export const agentScheduleBody = z.object({
  workflow: z.enum(AGENT_WORKFLOWS),
  // 5-field cron, UTC; the domain validates the expression itself.
  cron: z.string().min(9).max(100),
  contentTypeApiId: zId.optional(),
  enabled: z.boolean().optional(),
  autoApply: z.boolean().optional(),
  projectId: zStoredProjectId,
});
export const agentSchedulePatchBody = z.object({
  cron: z.string().min(9).max(100).optional(),
  enabled: z.boolean().optional(),
  autoApply: z.boolean().optional(),
  // null clears the content-type restriction.
  contentTypeApiId: zId.nullable().optional(),
  // null goes back to the environment's default.
  projectId: zStoredProjectId,
});
export const commentBody = z.object({
  body: z.string().min(1).max(20_000),
  author: zShort.optional(),
  parentId: zId.optional(),
});
export const createTaskBody = z.object({
  body: z.string().min(1).max(20_000),
  assignee: zShort.optional(),
});
export const updateTaskBody = z.object({
  status: z.enum(['open', 'resolved']).optional(),
  assignee: zShort.nullable().optional(),
});
const workflowStep = z.object({
  id: zId,
  name: zShort,
  requiredScope: z.string().max(64),
});
export const workflowBody = z.object({ name: zShort, steps: z.array(workflowStep).max(100) });
// Graph workflows. The graph itself is shape-checked by the use-case (parseWorkflowGraph plus
// node/edge bounds), so it stays opaque here; the body limit bounds its size.
const workflowDraftFields = {
  description: z.string().max(2000).optional(),
  contentTypes: z.array(zId).max(100).optional(),
  graph: z.unknown().optional(),
  gatesPublish: z.boolean().optional(),
};
export const workflowDraftBody = z.object({ name: zShort.optional(), ...workflowDraftFields });
/** `POST /workflows`: legacy `{name, steps}` (published as v1) or a graph draft. */
export const createWorkflowBody = z.union([
  // A malformed steps payload must not fall through to a name-only draft.
  workflowBody.strict(),
  z.strictObject({ name: zShort, ...workflowDraftFields }),
]);
export const validateWorkflowBody = z.object({ graph: z.unknown() });
export const workflowCopilotBody = z.object({
  prompt: z.string().min(1).max(4000),
  graph: z.unknown().optional(),
  contentTypes: z.array(zId).max(20).optional(),
});
const zJsonObject = z.record(z.string().max(128), z.unknown());
export const startWorkflowRunBody = z.object({
  workflowId: zId,
  version: z.number().int().positive().optional(),
  input: zJsonObject.optional(),
  vars: zJsonObject.optional(),
});
export const cancelWorkflowRunBody = z.object({ reason: z.string().max(500).optional() });
export const workflowEventBody = z.object({
  event: z.string().min(1).max(100),
  payload: zJsonObject.optional(),
});
export const decideWorkflowTaskBody = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().max(2000).optional(),
});
export const workflowSettingsBody = z.object({ separateDuties: z.boolean() });
export const trashSettingsBody = z.object({
  retentionDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_TRASH_RETENTION_DAYS)
    .nullable()
    .describe('Days a trashed entry is kept before it is deleted permanently; null is off'),
});
export const transitionBody = z.object({ workflowId: zId, toStepId: zId });
export const schemeBody = z.object({ name: zShort });
/** What a tag or concept carries beside its label (see `TermFieldsInput`). */
const termFields = {
  slug: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('URL slug, normalized (a-z, 0-9, hyphens). Made from the label when omitted'),
  description: z.string().max(2000).nullable().optional().describe('Plain text; null clears it'),
  labels: z
    .record(z.string().min(2).max(35).describe('A locale of the space'), z.string().max(256))
    .refine((r) => Object.keys(r).length <= 100, 'At most 100 locales')
    .optional()
    .describe(
      'Labels by locale (the whole set). The default locale’s sets the term’s own label; an ' +
        'empty value removes that locale’s label',
    ),
};
export const conceptBody = z.object({
  schemeId: zId,
  prefLabel: zShort,
  broaderId: zId.nullable().optional(),
  ...termFields,
});
export const conceptPatchBody = z.object({ prefLabel: zShort.optional(), ...termFields });
export const broaderBody = z.object({ broaderId: zId.nullable().optional() });
export const tagBody = z.object({ name: zShort, ...termFields });
export const tagPatchBody = z.object({ name: zShort.optional(), ...termFields });
export const entryMetadataBody = z.object({
  tags: z.array(zId).max(1000).optional(),
  concepts: z.array(zId).max(1000).optional(),
});

/** PUT /deployment/scheduler/alerts: replaces who is emailed (the addresses are checked there). */
export const schedulerAlertsBody = z.object({
  recipients: z
    .array(z.string().max(320))
    .max(SCHEDULER_ALERT_MAX_RECIPIENTS)
    .describe('Email addresses; an empty list turns the emails off'),
});

/**
 * Per-locale settings to change, by locale; a locale left out keeps its own. Shapes are checked
 * here, and again (with the space's own locales and default) by the use-case.
 */
export const localeSettingsBody = z.object({
  localeSettings: z
    .record(
      z.string().min(2).max(35).describe('One of the space’s locales'),
      z
        .object({
          delivered: z
            .boolean()
            .optional()
            .describe('false: editable and previewable, never delivered (not the default locale)'),
          direction: z
            .enum(['ltr', 'rtl'])
            .optional()
            .describe('Which way its text runs; absent: from the language'),
        })
        .strict(),
    )
    .describe('Settings by locale'),
});

/**
 * A block catalog push. The blocks' deep shape (props, slots, placement, aliases) is checked by
 * the domain, which names each problem (`blocks[hero].slots.items`); here only its outline.
 */
export const blockCatalogPushBody = z.object({
  blocks: z
    .array(blockCatalogDocs.blockManifest.loose())
    .min(1)
    .max(BLOCK_CATALOG_LIMITS.blocks)
    .describe('The component manifests, in the order the editor’s dock lists them'),
  targets: z
    .array(blockCatalogDocs.blockCatalogTarget)
    .min(1)
    .max(BLOCK_CATALOG_LIMITS.targets)
    .describe('The blocks fields the catalog provides the variants of'),
  breakpoints: z
    .array(z.object({}).loose())
    .max(BREAKPOINT_LIMITS.count)
    .optional()
    .describe(
      'The site’s CSS breakpoints, mobile-first: { id, name, minWidth } each, minWidth strictly ' +
        'increasing. Absent: none (a push without them removes them)',
    ),
  dryRun: z.boolean().optional().describe('Return what the push would do; change nothing'),
  expectedVersion: z
    .int()
    .min(0)
    .optional()
    .describe('The version the push was reviewed against (0 before the first); another is a 409'),
  allowDestructive: z
    .boolean()
    .optional()
    .describe('Apply a push that removes blocks or block props (none an entry still holds)'),
  publish: z
    .boolean()
    .optional()
    .describe('Publish each changed type (default true); false leaves draft revisions'),
});

/**
 * An AI project as a create or an update sends it: every editable part, whole. Lengths are the
 * domain's (`checkAiProjectInput`) once normalized; here, the outline and room for whitespace.
 */
export const aiProjectBody = z.object({
  name: z
    .string()
    .max(AI_PROJECT_NAME_MAX * 2)
    .describe('Unique in the environment, ignoring case'),
  description: z
    .string()
    .max(AI_PROJECT_DESCRIPTION_MAX * 2)
    .nullable()
    .optional()
    .describe('Shown in pickers; never sent to a model'),
  instructions: z
    .string()
    .max(AI_PROJECT_INSTRUCTIONS_MAX * 2)
    .nullable()
    .optional()
    .describe(
      `What to do and avoid, terminology, facts to prefer: at most ${AI_PROJECT_INSTRUCTIONS_MAX} ` +
        'characters, fenced as guidance (it shapes how the model writes, never its task)',
    ),
  writer: aiProjectDocs.aiPersona
    .nullable()
    .optional()
    .describe('The voice the work is written in'),
  reader: aiProjectDocs.aiPersona.nullable().optional().describe('The audience it is written for'),
  references: z
    .array(
      z.object({
        assetId: zId,
        version: z
          .int()
          .min(1)
          .optional()
          .describe(
            'The file version to pin; absent: the one already pinned, or for a new reference the ' +
              'asset’s current file',
          ),
      }),
    )
    .max(AI_PROJECT_MAX_REFERENCES)
    .optional()
    .describe(
      `Documents or recordings in this environment, in order of importance (at most ` +
        `${AI_PROJECT_MAX_REFERENCES}); the first three are excerpted into calls, the rest listed`,
    ),
});
export const aiProjectUpdateBody = aiProjectBody.extend({
  expectedVersion: z.int().min(1).describe('The version you read; another is a 409'),
});
/** What a person did with a proposal made in a project: a count, never content. */
export const aiProjectOutcomeBody = z.object({
  capability: z
    .enum(AI_PROJECT_CAPABILITIES)
    .describe('The capability whose call made the proposal (drafting, layout, field-assist, …)'),
  outcome: z
    .enum(AI_PROPOSAL_OUTCOMES)
    .describe('Kept as proposed (`accepted`), kept after changing it (`edited`), or thrown away'),
  edit: z
    .enum(AI_EDIT_SIZES)
    .optional()
    .describe(
      'For `edited` only: how much changed, measured by the client over the proposed text ' +
        '(under a tenth `small`, under two fifths `medium`, more `large`)',
    ),
});
export const aiProjectDefaultBody = z.object({
  projectId: zId.nullable().describe('The project to make the default; null clears it'),
  expectedVersion: z
    .int()
    .min(1)
    .optional()
    .describe('The project’s version as you read it: one changed since is a 409'),
});

/**
 * An AI settings set. Whether each key is a capability, and each guidance within its length once
 * normalized, is the domain's check (`capabilities.media.guidance`); here the outline.
 */
export const aiSettingsSetBody = z.object({
  expectedVersion: z
    .int()
    .min(0)
    .describe('The version the settings were read at (0 before the first set); another is a 409'),
  capabilities: z
    .record(z.string().max(100), aiSettingsDocs.aiCapabilityInput)
    .refine((c) => Object.keys(c).length <= 50, { message: 'At most 50 capabilities' })
    .describe(
      'By capability id: each one named is replaced whole (tier and guidance back to null when ' +
        'left out); the rest are left as they are',
    ),
});

/**
 * A block config set. Whether each name is in the catalog, and whether each narrowing stays inside
 * what the code allows, is the domain's check (`blocks[grid].slots.items.max`); here the outline.
 */
export const blockConfigSetBody = z.object({
  expectedVersion: z
    .int()
    .min(0)
    .describe('The version the config was edited from (0 before the first set); another is a 409'),
  targets: z
    .array(blockConfigDocs.targetNarrowing)
    .max(BLOCK_CONFIG_LIMITS.targets)
    .describe('Narrowings of catalog targets: the top level of a blocks field'),
  blocks: z
    .array(blockConfigDocs.blockNarrowing)
    .max(BLOCK_CONFIG_LIMITS.blocks)
    .describe('Narrowings of blocks’ slots, wherever the block is placed'),
});

/**
 * A set of an entry's locks: the whole list. Whether the keys are a run the entry holds, and
 * whether two regions overlap, is the domain's check (`locks[1].keys`); here the outline.
 */
export const blockLocksSetBody = z.object({
  expectedVersion: z
    .int()
    .min(1)
    .optional()
    .describe('The entry’s currentVersion the locks were chosen from; another is a 409'),
  locks: z
    .array(blockLockDocs.blockLockInput)
    .max(BLOCK_LOCK_LIMITS.locks)
    .describe('Every lock the entry is to hold; one left out is unlocked'),
});

/** A decision on a moderation hold: why, optionally, kept with the hold and in the agent ledger. */
export const moderationDecisionBody = z.object({
  note: z.string().trim().max(2000).optional(),
});
