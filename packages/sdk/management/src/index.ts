/**
 * @contentworker/sdk-management — the framework-agnostic Management (CMA) client for
 * programmatic authoring: content types, entries, assets, releases, webhooks,
 * and space administration. Zero runtime dependencies; uses the platform
 * `fetch` (injectable for SSR, edge runtimes, and tests). Talks to the
 * Management API with a CMA key or admin token — the server enforces RBAC
 * scopes per operation, so a client is only as powerful as its token.
 */

import { bookmarkTracker } from './bookmark.js';
import { type AssetLink, ManagementError } from './errors.js';
import {
  inPool,
  SINGLE_UPLOAD_MAX_BYTES,
  sizeOf,
  sliceOf,
  type UploadBody,
  type UploadOptions,
  withRetry,
} from './upload.js';

export {
  type ApiError,
  type AssetInUse,
  type AssetLink,
  type AssetRightsRefusal,
  type AssetUsage,
  type FieldIssue,
  isAssetInUse,
  isAssetRightsError,
  isConflict,
  isNotFound,
  isRateLimited,
  isValidationError,
  ManagementError,
  type ManagementErrorWith,
  type RateLimited,
  type ValidationFailed,
} from './errors.js';
export {
  SINGLE_UPLOAD_MAX_BYTES,
  type UploadBody,
  type UploadOptions,
  type UploadProgress,
} from './upload.js';

/** Locale-keyed values, e.g. `{ 'en-US': 'Hello' }`. */
export type LocalizedValue = Readonly<Record<string, unknown>>;

/** Entry field values: field apiId → locale → value. */
export type EntryFields = Readonly<Record<string, LocalizedValue>>;

export type EntryStatus = 'draft' | 'changed' | 'published' | 'archived';
/** A version of an entry: its number, or its current draft or published version. */
export type VersionRef = number | 'draft' | 'published';
export type ContentTypeStatus = 'draft' | 'published';
export type AssetStatus = 'draft' | 'published' | 'archived';
export type ReleaseStatus = 'open' | 'published' | 'archived';
export type ScheduledActionType = 'publish' | 'unpublish';
export type ScheduledEntityType = 'Entry' | 'Release';
export type ScheduledActionStatus = 'pending' | 'completed' | 'canceled' | 'failed';
export type ApiKeyKind = 'cma' | 'cda' | 'cpa';

/** An allowed value of an `in` rule: bare, or with the label an editor picks it by. */
export type FieldOption =
  | string
  | number
  | { readonly value: string | number; readonly label: string };

/** A field's validation rules. Entries store and are compared on an option's `value`. */
/** A named pattern a Symbol or Text field can use instead of writing a regular expression. */
export type PatternPreset = 'email' | 'url' | 'slug' | 'phone' | 'hexColor' | 'usZipCode';

/** How a Date field's value is written: `2026-11-03`, `2026-11-03T14:30` or `14:30`. */
export type DateFormat = 'date' | 'datetime' | 'time';

export interface FieldValidations {
  readonly in?: readonly FieldOption[];
  /** A pattern, or a named `preset` (saved with its pattern and flags filled in). */
  readonly regexp?: {
    readonly pattern?: string;
    readonly flags?: string;
    readonly preset?: PatternPreset;
  };
  readonly range?: { readonly min?: number; readonly max?: number };
  readonly size?: { readonly min?: number; readonly max?: number };
  readonly linkContentTypes?: readonly string[];
  /** A Date's inclusive bounds, written in its format. */
  readonly dateRange?: { readonly min?: string; readonly max?: string };
  /** An asset link's allowed MIME types, exact or by family (`image/*`). */
  readonly assetMimeTypes?: readonly string[];
  /** The error text a broken rule reports instead of the default, keyed by rule. */
  readonly messages?: {
    readonly in?: string;
    readonly regexp?: string;
    readonly range?: string;
    readonly size?: string;
    readonly dateRange?: string;
    readonly assetMimeTypes?: string;
  };
}

/**
 * Hide or disable a field while a sibling's value matches. A hidden field is not required; a
 * disabled one keeps its stored value, and a write that changes it is refused.
 */
export interface FieldRule {
  readonly action: 'hide' | 'disable';
  readonly when: {
    /** A sibling field's apiId, or a dot path into a sibling component (`hero.style`). */
    readonly field: string;
    readonly operator: 'eq' | 'ne' | 'in' | 'empty' | 'notEmpty' | 'gt' | 'lt';
    readonly value?: string | number | boolean | readonly (string | number)[];
  };
}

export interface FieldDefinition {
  readonly apiId: string;
  readonly name: string;
  readonly type: string;
  readonly localized?: boolean;
  readonly required?: boolean;
  /** How to fill the field: shown under the editor's input and given to a model. */
  readonly help?: string;
  /** An example shown in the empty input. */
  readonly placeholder?: string;
  /** What the field means, for agents and API readers. */
  readonly description?: string;
  readonly validations?: FieldValidations;
  readonly rules?: readonly FieldRule[];
  /** For a Date field. */
  readonly format?: DateFormat;
  readonly [key: string]: unknown;
}

export interface ContentType {
  readonly apiId: string;
  readonly name: string;
  readonly displayField: string;
  readonly fields: readonly FieldDefinition[];
  /** Where its entries live on the site, e.g. `/blog/{slug}`. */
  readonly urlPattern?: string;
  /** Holds at most one entry, read by type with the delivery client's `getSingleton`. */
  readonly singleton?: true;
  /** The admin's sidebar lists types under their group. */
  readonly group?: string;
  readonly description?: string;
  /** A kebab-case icon name the admin draws beside the type. */
  readonly icon?: string;
  /** How an agent should write this type's entries. Plain text, never delivered. */
  readonly agentInstructions?: string;
  /** Editor-only: how the admin's entry form arranges the fields. Never delivered. */
  readonly layout?: ContentTypeLayout;
  /** Editor-only: where the admin previews entries on your frontend. Never delivered. */
  readonly preview?: ContentTypePreview;
  readonly version: number;
  readonly status: ContentTypeStatus;
}

/**
 * A type's preview URL template: an https URL (http to localhost only on a local stack) with a fixed
 * host, e.g. `https://site.example/__preview?entry={id}#token={token}`. Placeholders, each filled
 * URL-encoded: `{id}`, `{token}` (required), `{locale}`, `{space}`, `{environment}` and
 * `{field:<apiId>}` (a Symbol, Slug, Integer, Number or Date field).
 */
export interface ContentTypePreview {
  readonly urlTemplate: string;
}

/** A minted preview link: the token reads one entry, drafts included, until `expiresAt`. */
export interface PreviewLink {
  /** The entry on the Preview API. */
  readonly url: string;
  /** The entry on your frontend, from its type's preview template; absent without one. */
  readonly frontendUrl?: string;
  /** Shown once. */
  readonly token: string;
  readonly expiresAt: string;
}

/** The entry form's tabs, each of named or unnamed groups of top-level field apiIds. */
export interface ContentTypeLayout {
  readonly tabs: readonly {
    readonly apiId: string;
    readonly name: string;
    readonly groups: readonly {
      readonly name?: string;
      readonly fields: readonly string[];
      readonly collapsed?: boolean;
    }[];
  }[];
}

/** What waits on a human decision in the environment (`GET …/approvals/count`). */
export interface PendingApprovalsCount {
  /** Workflow steps paused for a person (approvals, reviews, event waits). */
  readonly workflowTasks: number;
  /** Agent proposals awaiting review. */
  readonly agentReviews: number;
  /** Entries moderation took offline, waiting on a person to republish or keep them. */
  readonly moderationHolds: number;
  readonly total: number;
}

/**
 * An entry the moderation agent unpublished after a publish (`GET …/moderation-holds`). `open`
 * waits on a person; `cleared` means moderation passed a later published version.
 */
export interface ModerationHold {
  readonly id: string;
  readonly entryId: string;
  readonly contentTypeApiId: string;
  /** The version moderation judged: what `republish` publishes again. */
  readonly entryVersion: number;
  /** The categories the classifier flagged (`hate`, `house_rules`, …). */
  readonly flags: readonly string[];
  readonly status: 'open' | 'republished' | 'kept' | 'cleared';
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly decidedBy?: string;
  readonly note?: string;
  /** On a listed open hold: a newer version is live, so `republish` only closes it. */
  readonly stale?: true;
}

/** What a decision on a hold answers. */
export interface ModerationDecision {
  readonly hold: ModerationHold;
  /** The entry as the decision left it; null when it is gone. */
  readonly entry: Entry | null;
  /** True when this decision published the entry. */
  readonly published: boolean;
}

/** How many entries a content type holds, by status; `total` is the live ones (not the trash). */
export interface ContentTypeEntryCounts {
  readonly contentType: string;
  readonly total: number;
  readonly draft: number;
  readonly changed: number;
  readonly published: number;
  readonly archived: number;
}

/** One distinct value of a field and how many entries (not in the trash) hold it. */
export interface FieldValueCount {
  readonly value: string | number | boolean;
  readonly count: number;
}

/** A page of a field's distinct values; `nextCursor` is absent on the last page. */
export interface FieldValuesPage {
  readonly items: readonly FieldValueCount[];
  readonly nextCursor?: string;
}

/** What still depends on a content type (`contentTypes.dependents`). */
export interface ContentTypeDependents {
  readonly contentType: string;
  readonly entries: { readonly live: number; readonly trashed: number };
  /** Other types' fields whose links are restricted to it; `field` is a path. */
  readonly linkedFrom: readonly { readonly contentType: string; readonly field: string }[];
  readonly menus: readonly { readonly id: string; readonly handle: string }[];
  readonly redirects: readonly { readonly id: string; readonly source: string }[];
  readonly urlPattern?: string;
}

/** What `contentTypes.delete` did: the type is gone, or a job is deleting its entries first. */
export type ContentTypeDeletion =
  | { readonly deleted: true }
  | { readonly deleted: false; readonly job: BulkJob };

export interface ContentTypeDraft {
  readonly apiId: string;
  readonly name: string;
  readonly displayField: string;
  readonly fields: readonly FieldDefinition[];
  /**
   * Where its entries live on the site: `{id}`, `{locale}` or a Slug field's apiId, e.g.
   * `/blog/{slug}`. A publish that changes that slug redirects the old path to the new one.
   * `null` clears it.
   */
  readonly urlPattern?: string | null;
  /**
   * Holds at most one entry (site settings, a home page): a second is refused, and Delivery
   * serves the one at `GET …/singletons/:apiId`. Turning it on is refused while the type has more
   * than one entry. Left out of a revision, unchanged.
   */
  readonly singleton?: boolean;
  /** Each of these: left out keeps it on a revision; `null` clears it. */
  readonly group?: string | null;
  readonly description?: string | null;
  readonly icon?: string | null;
  readonly agentInstructions?: string | null;
  readonly layout?: ContentTypeLayout | null;
  readonly preview?: ContentTypePreview | null;
}

/**
 * An operation an installed plugin offers (manifest v2), as `apps.operations()` lists it: only the
 * ones the client's token may invoke, with the JSON Schema of their input and output.
 */
export interface AppOperation {
  /** The plugin id, e.g. `com.example.seo`. */
  readonly plugin: string;
  readonly pluginName: string;
  readonly pluginVersion: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** The scope a caller holds to invoke it. */
  readonly requires: string;
  /** `async`: call it with `apps.start` and read the output from the job. */
  readonly mode: 'sync' | 'async';
  readonly input: Readonly<Record<string, unknown>>;
  readonly output?: Readonly<Record<string, unknown>>;
}

/**
 * An async app operation's job, as `apps.start` returns it and `apps.job` reads it. Kept a day;
 * `output` is set once `completed`, `error` once `failed`.
 */
export interface AppOperationJob<T = unknown> {
  readonly id: string;
  readonly plugin: string;
  readonly pluginVersion: string;
  readonly operation: string;
  readonly status: 'pending' | 'running' | 'completed' | 'failed';
  readonly input: unknown;
  readonly output?: T;
  readonly error?: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly expiresAt: string;
}

/** A redirect: a front end (or an edge Worker) applies it; contentworker serves no site. */
export interface Redirect {
  readonly id: string;
  /** A path: exact, or a pattern of `[param]` segments and a trailing `[...splat]`. */
  readonly source: string;
  /** A path or an https URL; `[param]`/`[...splat]` insert what the source captured. */
  readonly destination: string;
  readonly status: 301 | 302 | 307 | 308;
  readonly locale?: string;
  readonly enabled: boolean;
  readonly note?: string;
  /** Written by someone, imported, or made by a publish that changed a slug. */
  readonly origin: 'manual' | 'import' | 'slug';
  readonly entryId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RedirectInput {
  readonly source: string;
  readonly destination: string;
  /** Default 301. */
  readonly status?: 301 | 302 | 307 | 308;
  /** One locale only; `null` (or absent) for every locale. */
  readonly locale?: string | null;
  readonly enabled?: boolean;
  readonly note?: string | null;
}

/** A redirect whose destination is redirected again, and where its chain ends. */
export interface RedirectChain {
  readonly id: string;
  readonly via: readonly string[];
  readonly destination: string;
}

export interface RedirectWrite {
  readonly redirect: Redirect;
  /** Chains it takes part in: allowed, one hop slower; `collapseChains` straightens them. */
  readonly chains: readonly RedirectChain[];
}

// --- site migration ------------------------------------------------------------

/** Where a run finds its pages: a sitemap (or index, or the origin), or a same-origin crawl. */
export interface MigrationSource {
  readonly kind: 'sitemap' | 'crawl';
  readonly url: string;
  /** Path globs a page must match one of (`*` in a segment, `**` across); empty, every page. */
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly maxPages: number;
}

export interface MigrationRunInput {
  /** Default: the source host. */
  readonly name?: string;
  /** Score a page needs to count as validated, 0..1 (default 0.8). */
  readonly threshold?: number;
  readonly source: Pick<MigrationSource, 'kind' | 'url'> &
    Partial<Pick<MigrationSource, 'include' | 'exclude' | 'maxPages'>>;
  /**
   * Tokens its authoring agents' model calls may take in all (default 12,000,000, 250,000 to
   * 15,000,000). It can't be changed afterwards.
   */
  readonly agentTokenCap?: number;
}

export interface MigrationRun {
  readonly id: string;
  readonly name: string;
  readonly source: MigrationSource;
  /** The step that last finished. */
  /** `stopped`: its background driver ended without publishing; it can still be taken by hand. */
  readonly status: 'created' | 'inventoried' | 'clustered' | 'stopped' | 'failed';
  readonly threshold: number;
  readonly inventory: {
    readonly discovered: number;
    readonly added: number;
    readonly skipped: {
      readonly robots: number;
      readonly filtered: number;
      readonly offOrigin: number;
      readonly overLimit: number;
      readonly invalid: number;
    };
    readonly warnings: readonly string[];
  } | null;
  readonly error: string | null;
  /** The release its entries were added to, when publishing goes through one. */
  readonly releaseId: string | null;
  /** When its templates were taken on in the background: it isn't clustered again after. */
  readonly clusteringHeldAt: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly createdBy: string | null;
  readonly updatedAt: string;
}

export type MigrationPageStage =
  | 'discovered'
  | 'clustered'
  | 'transformed'
  | 'validated'
  | 'needs-fix'
  | 'loaded'
  | 'published';

/** A stored file, by hash and size: its bytes are never sent inline. */
export interface MigrationArtifact {
  readonly sha256: string;
  readonly bytes: number;
}

/** Who acts, by reference: an API key, a team member, or the deployment. */
export type MigrationActor =
  | { readonly kind: 'key'; readonly keyId: string }
  | { readonly kind: 'member'; readonly memberId: string }
  | { readonly kind: 'deployment' };

/** How a template's script did the last time it was tried. */
export interface MigrationTrySummary {
  readonly at: string;
  readonly scriptSha256: string;
  readonly pages: number;
  /** Pages whose output had the right shape for the model. */
  readonly ok: number;
  /** Pages scored at or above the run's threshold. */
  readonly passed: number;
  readonly meanScore: number;
  readonly problems: readonly string[];
}

export interface MigrationTemplate {
  readonly id: string;
  readonly runId: string;
  readonly label: string;
  /** `approving` while an approval writes its content type; `authoring` again once reopened. */
  readonly status: 'pending' | 'authoring' | 'approving' | 'approved';
  readonly pageCount: number;
  readonly samplePageIds: readonly string[];
  readonly contentTypeId: string | null;
  readonly script: MigrationArtifact | null;
  /** The content type its pages are proposed to become. */
  readonly proposal: ContentTypeDraft | null;
  readonly lastTry: MigrationTrySummary | null;
  /** Who approved it: its pages are loaded as them. */
  readonly approvedBy: MigrationActor | null;
  /** What `approve` takes as `reviewed`: the proposal and script version as you read them. */
  readonly reviewDigest: string;
  /**
   * On a read of one template, once approved: pages the transform would take, and pages loaded or
   * published from an earlier approved version (left as they are).
   */
  readonly pageVersions?: { readonly toTransform: number; readonly loadedEarlier: number } | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A page's output from a try, rich text resolved to documents. */
export interface MigrationOutput {
  readonly fields: Readonly<Record<string, unknown>>;
  readonly blocks: readonly {
    readonly variant: string;
    readonly fields: Readonly<Record<string, unknown>>;
  }[];
  readonly assets: readonly { readonly url: string; readonly alt?: string }[];
  readonly links: readonly { readonly href: string }[];
}

export interface MigrationTryResult {
  readonly summary: MigrationTrySummary;
  readonly results: readonly {
    readonly pageId: string;
    readonly url: string;
    readonly ok: boolean;
    readonly output?: MigrationOutput;
    readonly score?: NonNullable<MigrationPage['score']>;
    readonly issues: readonly string[];
    readonly error?: string;
    /** What the script logged: untrusted page text. */
    readonly logs: readonly string[];
  }[];
}

/** A page a step couldn't take through, and why. */
export interface MigrationPageFailure {
  readonly pageId: string;
  readonly url: string;
  readonly error: string;
}

export interface MigrationTransformResult {
  readonly transformed: number;
  readonly validated: number;
  readonly needsFix: number;
  readonly failed: readonly MigrationPageFailure[];
  /** Pass as `after` to go on; absent at the end. */
  readonly next?: string;
  readonly more: boolean;
}

export interface MigrationLoadResult {
  readonly loaded: number;
  readonly failed: readonly MigrationPageFailure[];
  readonly assetFailures: readonly MigrationPageFailure[];
  readonly unresolvedLinks: number;
  readonly deferred: readonly MigrationPageFailure[];
  /** Pages left as they are because an earlier version made their output: transform them first. */
  readonly stale: number;
  readonly more: boolean;
}

export interface MigrationRelinkResult {
  readonly checked: number;
  readonly relinked: number;
  readonly unresolvedLinks: number;
  readonly skipped: readonly MigrationPageFailure[];
  readonly next?: string;
}

export interface MigrationRedirectsResult {
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly skipped: {
    readonly identity: number;
    readonly noUrlPattern: number;
    readonly unresolved: number;
  };
  readonly chains: readonly RedirectChain[];
}

export interface MigrationPublishResult {
  readonly published: number;
  /** Entries added to the release. */
  readonly added: number;
  readonly releaseId?: string;
  readonly failed: readonly MigrationPageFailure[];
  readonly next?: string;
}

/** Publish through a release instead (needs `content:write` too). */
export interface MigrationPublishTarget {
  readonly viaRelease?: boolean;
  readonly releaseId?: string;
  readonly releaseTitle?: string;
}

/** A run's background driver, and the go-ahead to publish given to it. */
export interface MigrationDriver {
  /** `unknown`: it couldn't be asked now. `waiting`: for an approval, the go-ahead or a retry. */
  readonly state: 'none' | 'running' | 'waiting' | 'paused' | 'finished' | 'unknown';
  /** Null when never started, or started before this was recorded. */
  readonly startedBy: MigrationActor | null;
  readonly startedAt: string | null;
  readonly startedByYou: boolean;
  /** `unknown`: one may have been given before go-aheads were recorded. */
  readonly goAhead:
    | { readonly status: 'none' | 'unknown' }
    | (MigrationPublishTarget & {
        readonly status: 'given';
        readonly approvedBy: MigrationActor;
        readonly approvedAt: string;
        /** You gave it, so you can send the same one again. */
        readonly byYou: boolean;
        /** It certainly reached the driver; false when that isn't known. */
        readonly delivered: boolean;
      });
}

export interface MigrationPage {
  readonly id: string;
  readonly runId: string;
  readonly url: string;
  readonly path: string;
  readonly depth: number;
  readonly stage: MigrationPageStage;
  readonly templateId: string | null;
  readonly title: string | null;
  readonly lastModified: string | null;
  /** 0 when no response came. */
  readonly httpStatus: number | null;
  readonly html: MigrationArtifact | null;
  readonly output: MigrationArtifact | null;
  readonly score: {
    readonly overall: number;
    readonly textCoverage: number;
    readonly imagesMissing: number;
    readonly imagesLost: number;
    readonly sourceLinks: number;
    readonly outputLinks: number;
    readonly issues: readonly string[];
  } | null;
  readonly entryId: string | null;
  /** Links in its entry to run pages that had no entry yet, left for the relink pass. */
  readonly unresolvedLinks: number;
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MigrationRunView {
  readonly run: MigrationRun;
  /** Absent from a server that doesn't report it yet. */
  readonly driver?: MigrationDriver;
  readonly pages: {
    readonly total: number;
    readonly fetched: number;
    readonly failed: number;
    readonly byStage: Readonly<Partial<Record<MigrationPageStage, number>>>;
  };
  /** Largest first. */
  readonly templates: readonly MigrationTemplate[];
  /** What its authoring agents may take, and have. Absent from a server older than token caps. */
  readonly agentTokens?: {
    readonly cap: number;
    /** Counted, with the whole reservation of a call whose use was never learned. */
    readonly spent: number;
    /** Held for calls under way. */
    readonly reserved: number;
    /** Templates whose agent stopped at the cap: author them by hand or over MCP. */
    readonly stoppedTemplateIds: readonly string[];
  };
}

export interface MigrationFetchResult {
  readonly fetched: number;
  readonly failed: number;
  /** Pages a crawl found on this batch and added. */
  readonly added: number;
  /** Pages are still waiting: fetch again while true. */
  readonly more: boolean;
  /** The site can't be read now (robots.txt unreadable); nothing was written. */
  readonly unavailable?: string;
}

/** Where a menu item points: an entry (by its type's URL pattern), a taxonomy term, or a URL. */
export type MenuLink =
  | { readonly type: 'entry'; readonly entryId: string }
  | { readonly type: 'term'; readonly termKind: 'tag' | 'concept'; readonly termId: string }
  | { readonly type: 'url'; readonly url: string };

export interface MenuItem {
  readonly id: string;
  /** Required for a URL link; absent, the entry's display field or the term's label. */
  readonly label?: string;
  readonly link: MenuLink;
  readonly target?: '_blank';
  readonly attrs?: Readonly<Record<string, string>>;
  readonly children: readonly MenuItem[];
}

/** An item to write: an id given is kept (a move names it), one left out is made. */
export interface MenuItemInput {
  readonly id?: string;
  readonly label?: string | null;
  readonly link: MenuLink;
  readonly target?: '_self' | '_blank' | null;
  readonly attrs?: Readonly<Record<string, string>> | null;
  readonly children?: readonly MenuItemInput[];
}

/** A named place inside a block that holds other blocks: a nested blocks field. */
export interface BlockSlot {
  readonly apiId: string;
  readonly name: string;
  readonly help?: string;
  /** The block ids the slot takes. */
  readonly allowedChildren: readonly string[];
  readonly min?: number;
  readonly max?: number;
}

/**
 * One component your site renders, as data: what `contentworker blocks push` sends. `id` is
 * stored on each block as `_type` and is never reused; renaming it keeps the old one in `aliases`.
 * Props are field definitions; a style prop is a token (a Symbol with `validations.in`).
 */
export interface BlockManifest {
  readonly id: string;
  readonly name: string;
  readonly group?: string;
  readonly description?: string;
  readonly thumbnail?: { readonly assetId: string } | { readonly url: string };
  readonly aliases?: readonly string[];
  readonly fields: readonly FieldDefinition[];
  readonly slots?: readonly BlockSlot[];
  /** Only these blocks' slots may hold it, and never the top level. */
  readonly allowedParents?: readonly string[];
  /**
   * Props that take per-breakpoint overrides, stored on each block in `_responsive`: top-level
   * tokens (a Symbol, Integer or Number with `validations.in`) or Booleans.
   */
  readonly responsive?: readonly string[];
}

/**
 * One of the site's CSS breakpoints, mobile-first: a block's bare props apply below the first,
 * `_responsive[id]` from `minWidth` up. `id` is never `base`.
 */
export interface Breakpoint {
  readonly id: string;
  readonly name: string;
  readonly minWidth: number;
}

/** A content type's top-level blocks field the catalog provides the variants of. */
export interface BlockCatalogTarget {
  readonly contentTypeApiId: string;
  readonly field: string;
  /** The blocks its top level takes; default every block without `allowedParents`. */
  readonly blocks?: readonly string[];
}

export interface BlockCatalogChanges {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
  readonly renamed: readonly { readonly from: string; readonly to: string }[];
  /** Present (true) when the breakpoints changed. */
  readonly breakpoints?: true;
}

/** One pushed version of the environment's block catalog. */
export interface BlockCatalog {
  readonly version: number;
  readonly hash: string;
  readonly blocks: readonly BlockManifest[];
  readonly targets: readonly BlockCatalogTarget[];
  /** Empty when the catalog declares none; absent from a server older than breakpoints. */
  readonly breakpoints?: readonly Breakpoint[];
  readonly changes: BlockCatalogChanges;
  readonly pushedAt: string;
  readonly pushedBy: string | null;
}

export type BlockCatalogSummary = Omit<BlockCatalog, 'blocks'> & { readonly blockCount: number };

export interface BlockCatalogPushInput {
  readonly blocks: readonly BlockManifest[];
  readonly targets: readonly BlockCatalogTarget[];
  /** The site's CSS breakpoints, mobile-first (at most 6); absent, none. */
  readonly breakpoints?: readonly Breakpoint[];
  /** Answer what the push would do; change nothing. */
  readonly dryRun?: boolean;
  /** The version you reviewed (a dry run's `previousVersion`): another one is a 409. */
  readonly expectedVersion?: number;
  /** Apply a push that removes blocks or block props (none an entry still holds). */
  readonly allowDestructive?: boolean;
  /** Publish each changed type (default true). */
  readonly publish?: boolean;
}

/** What a push did, or would do. */
export interface BlockCatalogPush {
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly unchanged: boolean;
  readonly previousVersion: number;
  readonly version: number;
  readonly hash: string;
  readonly changes: BlockCatalogChanges;
  readonly contentTypes: readonly {
    readonly contentTypeApiId: string;
    readonly fields: readonly ({ readonly field: string } & BlockCatalogChanges)[];
    readonly destructive: boolean;
    readonly version: number;
    readonly published: boolean;
  }[];
  readonly destructive: boolean;
  /** What it would remove that entries still hold: a push with any is refused. */
  readonly inUse: readonly {
    readonly contentTypeApiId: string;
    readonly at: string;
    readonly kind: 'variant' | 'field';
    readonly entries: readonly string[];
  }[];
  /**
   * Blocks holding overrides the push makes stale (their breakpoint or prop removed), by block,
   * breakpoint and prop: reported, never refused; each entry's next save drops them. Absent from a
   * server older than breakpoints.
   */
  readonly staleOverrides?: readonly {
    readonly contentTypeApiId: string;
    readonly block: string;
    readonly breakpoint: string;
    readonly prop: string;
    readonly blocks: number;
    readonly entries: number;
    /** False when the type had more entries than the count reads. */
    readonly complete: boolean;
  }[];
  readonly warnings: readonly {
    readonly field: string;
    readonly entries: number;
    readonly message: string;
  }[];
}

export interface BlockCatalogUsage {
  readonly version: number | null;
  readonly blocks: readonly {
    readonly id: string;
    readonly entries: number;
    readonly contentTypes: readonly {
      readonly contentTypeApiId: string;
      readonly entries: number;
    }[];
  }[];
  readonly scanned: number;
  /** False when a type had more entries than the count reads: a lower bound. */
  readonly complete: boolean;
}

/** How the block config narrows a slot: each key only ever tighter than the code. */
export interface SlotNarrowing {
  /** A non-empty subset of the slot's `allowedChildren`. */
  readonly allowedChildren?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  /** Editors can't add, remove, move or reorder its blocks; edits inside them are fine. */
  readonly locked?: boolean;
}

/** How the block config narrows a catalog target: the top level of a blocks field. */
export interface TargetNarrowing {
  readonly contentTypeApiId: string;
  readonly field: string;
  /** A non-empty subset of the blocks the target takes. */
  readonly blocks?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly locked?: boolean;
}

/** How the block config narrows one block's slots, wherever it is placed. */
export interface BlockNarrowing {
  readonly block: string;
  readonly slots: Readonly<Record<string, SlotNarrowing>>;
}

/** What admins allow of the block catalog. Version 0, empty, before the first set. */
export interface BlockConfig {
  readonly version: number;
  readonly targets: readonly TargetNarrowing[];
  readonly blocks: readonly BlockNarrowing[];
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}

export interface BlockConfigSetInput {
  /** The version you edited from (0 before the first set): another one is a 409. */
  readonly expectedVersion: number;
  readonly targets: readonly TargetNarrowing[];
  readonly blocks: readonly BlockNarrowing[];
}

export interface BlockConfigSet {
  readonly config: BlockConfig;
  /** The config was already this: nothing written. */
  readonly unchanged: boolean;
}

/**
 * The space's AI capabilities, each one an id an administrator reads in Settings → AI. Turned off,
 * the requests that need one are refused with 409 `ai_capability_disabled`.
 */
export type AiCapability =
  | 'drafting'
  | 'layout'
  | 'assistant'
  | 'field-assist'
  | 'translation'
  | 'media'
  | 'search'
  | 'agents'
  | 'workflows';

/** One capability's settings. */
export interface AiCapabilitySetting {
  readonly enabled: boolean;
  /** The tier its calls run on; null: each call site's own default. */
  readonly tier: 'flagship' | 'balanced' | 'fast' | null;
  /** Plain text added after the built-in prompt as quoted guidance; null: none. */
  readonly guidance: string | null;
  /**
   * `tier` held to the deployment's `maxTier`: the tier its calls actually run on (null when
   * `tier` is).
   */
  readonly effectiveTier: 'flagship' | 'balanced' | 'fast' | null;
}

/** A space's AI settings. Version 0, everything on, before the first set. */
export interface AiSettings {
  readonly version: number;
  /**
   * The most capable tier the deployment runs (`flagship`: no cap). A capability's tier above it
   * is kept as set, and runs on this one.
   */
  readonly maxTier: 'flagship' | 'balanced' | 'fast';
  readonly capabilities: Readonly<Record<AiCapability, AiCapabilitySetting>>;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}

export interface AiSettingsSetInput {
  /** The version you read (0 before the first set): another one is a 409. */
  readonly expectedVersion: number;
  /**
   * Each capability named is replaced whole (tier and guidance back to null when left out); the
   * rest stay as they are.
   */
  readonly capabilities: Partial<
    Record<
      AiCapability,
      {
        readonly enabled: boolean;
        readonly tier?: AiCapabilitySetting['tier'];
        readonly guidance?: string | null;
      }
    >
  >;
}

export interface AiSettingsSet {
  readonly settings: AiSettings;
  /** The settings were already this: nothing written. */
  readonly unchanged: boolean;
}

/** A persona of an AI project: who is writing, or who it is for. */
export interface AiPersona {
  readonly name: string;
  /** Who they are, what they know and care about, how they speak or read. */
  readonly description: string;
}

/** A reference file of an AI project, pinned to one of the asset's file versions. */
export interface AiReference {
  readonly assetId: string;
  readonly version: number;
}

/** A reference as a project read reports it: its pinned file's text status. */
export interface AiReferenceStatus extends AiReference {
  /** The text is there, being read, or there is none. */
  readonly text: 'ready' | 'pending' | 'none';
  /**
   * Why there is none: `too_large` and `unsupported` are final; `media_off`, `budget` and `failed`
   * can be retried (`aiProjects.extract`); `not_extracted`: the next call that uses it reads it.
   */
  readonly reason?:
    | 'too_large'
    | 'unsupported'
    | 'media_off'
    | 'budget'
    | 'failed'
    | 'not_extracted';
  /** The asset has a newer file: move the pin with `aiProjects.update`. */
  readonly updateAvailable: boolean;
  readonly gone?: true;
  /** The text's size in UTF-8 bytes, when it is `ready`. */
  readonly textBytes?: number;
  /** `aiProjects.extract` would be taken now. */
  readonly retryable?: true;
}

/** An environment's reusable context for AI work. */
export interface AiProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly instructions: string | null;
  readonly writer: AiPersona | null;
  readonly reader: AiPersona | null;
  readonly references: readonly AiReference[];
  /** What every AI call that names no project takes. */
  readonly isDefault: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly createdBy: string | null;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
}

/** An AI project with each reference's text status. */
export interface AiProject extends Omit<AiProjectSummary, 'references'> {
  readonly references: readonly AiReferenceStatus[];
}

/** A project as `aiProjects.create` and `aiProjects.update` send it: every editable part. */
export interface AiProjectInput {
  readonly name: string;
  readonly description?: string | null;
  readonly instructions?: string | null;
  readonly writer?: AiPersona | null;
  readonly reader?: AiPersona | null;
  /** Without `version`, the pin already held, or a new reference's current file. */
  readonly references?: readonly { readonly assetId: string; readonly version?: number }[];
}

/** What a call that took an AI project used of it: `project` in its answer. */
export interface AiProjectUse {
  readonly id: string;
  readonly version: number;
  readonly references: readonly {
    readonly assetId: string;
    readonly version: number;
    readonly used: boolean;
    /** Character ranges of its text the call sent, `[start, end)`. */
    readonly ranges?: readonly (readonly [number, number])[];
    /** Why it was left out. */
    readonly reason?: 'forbidden' | 'no_text' | 'pending' | 'gone' | 'budget';
  }[];
}

/** One page of a reference's text. */
export interface AiReferencePage {
  readonly projectId: string;
  readonly assetId: string;
  readonly version: number;
  /** Where the page starts, in UTF-8 bytes of the text. */
  readonly offset: number;
  /** Pass as `offset` for the next page; null at the end. */
  readonly nextOffset: number | null;
  /** The text's length in UTF-8 bytes. */
  readonly total: number;
  readonly text: string;
}

/** A slot's rules once the config is laid over the code. */
export interface EffectiveSlotRules {
  readonly allowedChildren: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly locked: boolean;
  readonly narrowed: boolean;
}

/** The rules every catalog target and block slot follows, for a canvas or dock to offer. */
export interface EffectiveBlockRules {
  readonly catalogVersion: number | null;
  readonly configVersion: number;
  readonly targets: readonly (Omit<EffectiveSlotRules, 'allowedChildren'> & {
    readonly contentTypeApiId: string;
    readonly field: string;
    readonly blocks: readonly string[];
  })[];
  readonly blocks: readonly {
    readonly block: string;
    readonly slots: Readonly<Record<string, EffectiveSlotRules>>;
  }[];
  /** Config parts the catalog no longer has: ignored, never an error. */
  readonly stale: readonly { readonly at: string; readonly message: string }[];
}

/** A navigation menu: a named tree of links, served resolved by Delivery. */
export interface Menu {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly description?: string;
  readonly items: readonly MenuItem[];
  /** Send it back with a change to be refused (409) rather than overwrite a save made since. */
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MenuSummary {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly description?: string;
  readonly itemCount: number;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface MenuInput {
  readonly handle: string;
  readonly name: string;
  readonly description?: string | null;
  readonly items?: readonly MenuItemInput[];
}

/** A menu item as Delivery would resolve it now, or why it would be dropped. */
export interface MenuItemPreview {
  readonly id: string;
  readonly link: MenuLink;
  readonly label: string;
  readonly url: string | null;
  /** `hidden`: content the caller's grants don't let them read. */
  readonly status: 'live' | 'unpublished' | 'missing' | 'no_url' | 'hidden';
  readonly children: readonly MenuItemPreview[];
}

/** A menu item resolved as Delivery serves it (sdk-core's `DeliveredMenuItem`). */
export interface ResolvedMenuItem {
  readonly id: string;
  readonly label: string;
  /** null for a term link: route a term by its slug. */
  readonly url: string | null;
  readonly target?: '_blank';
  readonly attrs?: Readonly<Record<string, string>>;
  readonly entry?: { readonly id: string; readonly contentType: string };
  readonly term?: {
    readonly kind: 'tag' | 'concept';
    readonly id: string;
    readonly slug: string;
    readonly schemeId?: string;
  };
  readonly children: readonly ResolvedMenuItem[];
}

export interface ResolvedMenu {
  readonly handle: string;
  readonly name: string;
  readonly description?: string;
  readonly locale: string;
  readonly items: readonly ResolvedMenuItem[];
}

/**
 * Who wrote an entry and when (`sys.createdBy` and the rest in a query). An actor is a person's id,
 * `admin-token`, an API key's kind, or `agent:<name>`, `workflow:<id>`, `plugin:<id>` or `system`.
 * Null when unknown: an entry from before authorship was recorded, or one never published.
 */
export interface EntryAuthorship {
  readonly createdAt: string | null;
  readonly createdBy: string | null;
  /** Who made the last change, the one `updatedAt` records. */
  readonly updatedBy: string | null;
  /** Kept through unpublish and republish. */
  readonly firstPublishedAt: string | null;
}

/** One predicate of a saved view's query, as an entries query takes it. */
export interface SavedViewFilter {
  /** A field apiId, a component path (`seo.title`) or a `sys.*` field. */
  readonly field: string;
  /** `eq`, `ne`, `in`, `nin`, `gt`, `gte`, `lt`, `lte`, `between`, `exists`, `match`, … */
  readonly op: string;
  readonly value?: unknown;
}

/** AND and OR groups of predicates, nestable (at most 4 deep, 20 predicates). */
export type SavedViewWhere =
  | SavedViewFilter
  | { readonly and: readonly SavedViewWhere[] }
  | { readonly or: readonly SavedViewWhere[] };

/** A saved view's structured query: never a query string. */
export interface SavedViewQuery {
  readonly filters?: readonly SavedViewFilter[];
  readonly where?: SavedViewWhere;
  readonly order?: readonly { readonly field: string; readonly direction: 'asc' | 'desc' }[];
  readonly search?: string;
  /** Query keys kept verbatim that this server doesn't apply (a run lists them in `ignored`). */
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** A named entries query and the columns to show, personal or shared with the space. */
export interface SavedView {
  readonly id: string;
  readonly name: string;
  /** null: the entries of every type. */
  readonly contentTypeApiId: string | null;
  readonly visibility: 'personal' | 'shared';
  /** Who created it; left out for a key that isn't served author ids. */
  readonly createdBy?: string;
  readonly query: SavedViewQuery;
  /** Columns besides the display field; absent is `sys.status`, `sys.updatedAt`. */
  readonly columns?: readonly string[];
  /** Send it back with a change to be refused (409) rather than overwrite a save made since. */
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SavedViewInput {
  readonly name: string;
  readonly contentTypeApiId?: string | null;
  /** Default `personal`; `shared` needs content:manage. */
  readonly visibility?: 'personal' | 'shared';
  readonly query?: SavedViewQuery;
  readonly columns?: readonly string[] | null;
}

/** One page of a saved view's entries, run with the caller's own grants. */
export interface SavedViewRun {
  readonly view: Pick<SavedView, 'id' | 'name' | 'contentTypeApiId' | 'revision' | 'columns'>;
  readonly items: readonly PreviewEntry[];
  readonly total: number;
  readonly nextCursor?: string;
  /** `query.extra` keys this server didn't apply. */
  readonly ignored?: readonly string[];
  /** The view's content type isn't in this environment: the page is empty for that reason. */
  readonly typeMissing?: true;
}

export interface Entry extends EntryAuthorship {
  readonly id: string;
  readonly contentTypeApiId: string;
  readonly status: EntryStatus;
  readonly currentVersion: number;
  readonly publishedVersion: number | null;
  /** The locked regions of its blocks, on a management read; absent when it holds none. */
  readonly blockLocks?: readonly BlockLock[];
}

/**
 * A locked region of an entry's blocks: one block, or a run of neighbours in one slot, by `_key`,
 * that editors can't add to, remove, move or swap (and with `freeze: 'all'`, can't edit).
 */
export interface BlockLock {
  /** The blocks field (a top-level field apiId) the region is in. */
  readonly field: string;
  readonly keys: readonly string[];
  /** `subtree`: the blocks and everything inside them. `self`: their own slots stay open. */
  readonly depth: 'subtree' | 'self';
  /** `structure`: fields stay editable. `all`: fields frozen too. */
  readonly freeze: 'structure' | 'all';
  readonly lockedBy: string;
  readonly lockedAt: string;
}

/** A lock as you set it: who and when are the server's; depth and freeze default to subtree, structure. */
export type BlockLockInput = Pick<BlockLock, 'field' | 'keys'> &
  Partial<Pick<BlockLock, 'depth' | 'freeze'>>;

export interface EntryBlockLocks {
  readonly entryId: string;
  readonly contentTypeApiId: string;
  /** The entry's `currentVersion`: send it back as `expectedVersion`. */
  readonly version: number;
  readonly locks: readonly BlockLock[];
  /** Locks whose blocks are gone: never blocking a save. */
  readonly stale: readonly BlockLock[];
}

export interface EntryBlockLocksSet extends EntryBlockLocks {
  /** The entry already held these locks: nothing written. */
  readonly unchanged: boolean;
}

/** An entry plus its current draft field values. */
/** Holds a publish, unpublish or version restore to the `currentVersion` the caller read. */
export interface Held {
  readonly expectedVersion?: number;
}

const held = (opts?: Held) =>
  opts?.expectedVersion === undefined ? '' : `?expectedVersion=${opts.expectedVersion}`;

export interface EntryView {
  readonly entry: Entry;
  readonly fields: EntryFields;
}

/**
 * A change to one locale of an entry's SEO metadata (its type's `Seo` field): a part left out keeps
 * its value, `null` clears it.
 */
export interface EntrySeoChange {
  /** The locale to change; the default locale when left out (only a localized Seo field takes another). */
  readonly locale?: string;
  readonly title?: string | null;
  readonly description?: string | null;
  /** Where the canonical copy lives when not here: a site path or an absolute http(s) URL. */
  readonly canonicalUrl?: string | null;
  /** Keep the page out of search results and the sitemap. */
  readonly noindex?: boolean | null;
  /** The social sharing image. */
  readonly ogImage?: { readonly id: string; readonly linkType: 'Asset' } | null;
}

/** Where a block goes: a parent block's slot (absent: the field itself) and a place in it. */
export interface BlockPlace {
  readonly parent?: { readonly key: string; readonly slot: string };
  readonly before?: string;
  readonly after?: string;
  readonly index?: number;
}

/**
 * One key-addressed op on a blocks field. `key` (and `parent.key`, `before`, `after`) is a block's
 * `_key`, or the `ref` an earlier op in the same patch gave a new block. `locale` defaults to the
 * space's default locale.
 */
export type BlockOp = { readonly field: string; readonly locale?: string } & (
  | ({
      readonly op: 'insert';
      readonly block: { readonly _type: string; readonly [field: string]: unknown };
      readonly ref?: string;
    } & BlockPlace)
  | {
      readonly op: 'update';
      readonly key: string;
      readonly set?: Readonly<Record<string, unknown>>;
      readonly unset?: readonly string[];
    }
  | { readonly op: 'move'; readonly key: string; readonly to: BlockPlace }
  | { readonly op: 'remove'; readonly key: string }
  | { readonly op: 'duplicate'; readonly key: string; readonly ref?: string }
);

/** What a block patch saved: the new draft, the key each ref was given and the ops that undo it. */
export interface BlockPatchResult extends EntryView {
  readonly keys: Readonly<Record<string, string>>;
  /** Null when a server plugin rewrote the blocks the patch wrote: no undo is offered then. */
  readonly inverse: readonly BlockOp[] | null;
}

/** A block patch's dry run (`entries.checkBlocks`): what the save would store, nothing written. */
export interface BlockPatchCheck {
  readonly valid: true;
  readonly contentTypeApiId: string;
  readonly fields: EntryFields;
  /** The patch as it would apply: refs, positions and locales resolved, every key present. */
  readonly applied: readonly BlockOp[];
  /** The key each `ref` would be given, minted for this answer only. */
  readonly keys: Readonly<Record<string, string>>;
  readonly skippedHooks: readonly string[];
}

/**
 * What to compose with AI (`entries.generateBlocks`): one place, an entry's blocks field
 * (`entryId`), a slot of one of its blocks (`parent`), or a new entry's field (`contentTypeApiId`).
 */
export type GenerateBlocksRequest = {
  readonly field: string;
  readonly prompt: string;
  readonly parent?: { readonly key: string; readonly slot: string };
  readonly locale?: string;
  readonly tier?: 'flagship' | 'balanced' | 'fast';
  /** The AI project to compose in: an id, null for none; absent, the environment's default. */
  readonly projectId?: string | null;
} & (
  | { readonly entryId: string; readonly contentTypeApiId?: never }
  | { readonly contentTypeApiId: string; readonly entryId?: never }
);

/** Composed blocks, as the patch that would add them; nothing is saved. */
export interface GeneratedBlocks {
  readonly contentTypeApiId: string;
  readonly entryId: string | null;
  /** Pass to `patchBlocks` with `ops`. Null for a new entry. */
  readonly expectedVersion: number | null;
  readonly locale: string;
  /** The ops (or the new entry's field) save as they are; false: read `issues` first. */
  readonly ready: boolean;
  /** One insert per block, at the end of the place. */
  readonly ops: readonly BlockOp[];
  /** The field as the ops leave it; for a new entry, the value to create it with. */
  readonly fields: EntryFields;
  /** Images the asset library had no answer for: those fields are left empty. */
  readonly unresolvedImages: readonly {
    readonly path: string;
    readonly query: string;
    /** The field is required: choose an image before saving. */
    readonly required?: true;
  }[];
  /**
   * What a save would still be refused for: a required image left unresolved (`image_required`)
   * and anything outside the field (a new entry's other required fields).
   */
  readonly issues: readonly { readonly field: string; readonly message: string }[];
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  /** The AI project the blocks took, and what of its references they used; null for none. */
  readonly project: AiProjectUse | null;
}

/** One block in an entry's outline (`entries.outlineBlocks`). */
export interface BlockOutline {
  readonly key: string | null;
  readonly type: string;
  readonly name: string;
  readonly label?: string;
  /** Where it sits, as validation issues name it: `body[2].items[0]`. */
  readonly path: string;
  /** Another block in the field holds the same key, so ops can't address it. */
  readonly ambiguous?: true;
  readonly children?: Readonly<Record<string, readonly BlockOutline[]>>;
}

export interface BlocksOutline {
  readonly entryId: string;
  /** The version outlined: pass it as `expectedVersion`. */
  readonly version: number;
  /** Blocks field → locale → its blocks. */
  readonly fields: Readonly<Record<string, Readonly<Record<string, readonly BlockOutline[]>>>>;
}

export interface EntryVersion {
  readonly entryId: string;
  readonly version: number;
  readonly fields: EntryFields;
  /** When this version was saved (ISO-8601). */
  readonly createdAt?: string;
}

/**
 * A narrative of the changes between two versions (`entries.versions.summarize`), written by a
 * model from the version diff alone, or built from it by rule (`source: 'heuristic'`).
 */
export interface ChangeSummary {
  readonly entryId: string;
  /** The version numbers the references resolved to. */
  readonly from: number;
  readonly to: number;
  /** One to three sentences, plain text: render it as text, never as markup. */
  readonly summary: string;
  /** Up to five notable changes, plain text; may be empty. */
  readonly highlights: readonly string[];
  readonly source: 'model' | 'heuristic';
  /** The tier that wrote it; null for the heuristic. */
  readonly tier: 'flagship' | 'balanced' | 'fast' | null;
  /** Why the heuristic wrote it (`mock`, `no visible changes`, a bad answer). */
  readonly fallback?: string;
  /** Answered from the cache, with no model call. */
  readonly cached: boolean;
  /** The diff was longer than the model reads, so the summary covers part of it. */
  readonly truncated: boolean;
  /** Fields that changed which you may read. */
  readonly changedFields: number;
  /** Fields that changed which you may not read: never shown to the model. */
  readonly hiddenChanges: number;
}

export type AssetKind = 'image' | 'video' | 'audio' | 'document' | 'other';

/** What a reader shows while a raster image loads; ingest computes it from the pixels. */
export interface AssetPlaceholder {
  /** The image's ThumbHash, base64: decode it on the client to a blurred preview. */
  readonly thumbhash: string;
  /** The image's dominant colour, `#rrggbb`. */
  readonly dominantColor: string;
}

export type AssetVideoStatus = 'pending' | 'processing' | 'ready' | 'error';

/** A video hosted by the video service: it plays as adaptive streaming, not from `file.url`. */
export interface AssetVideo {
  /** The host that owns the bytes, e.g. `stream`. */
  readonly provider: string;
  /** The host's id for the video. */
  readonly videoId: string;
  readonly status: AssetVideoStatus;
  readonly hlsUrl?: string;
  readonly dashUrl?: string;
  /** Poster frame. */
  readonly thumbnailUrl?: string;
  readonly durationSeconds?: number;
  /** Why processing failed, while `status` is `error`. */
  readonly errorReason?: string;
}

/** The stored file. On a Management read, `url` is a short-lived signed read URL. */
export interface AssetFile {
  readonly url: string;
  readonly fileName: string;
  /** MIME type. */
  readonly contentType: string;
  readonly size?: number;
  readonly width?: number;
  readonly height?: number;
  /** Absent until ingest has computed one. */
  readonly placeholder?: AssetPlaceholder;
  /** Present on a hosted video. */
  readonly video?: AssetVideo;
}

/** 0..1 on each axis: crops are anchored here. */
export interface FocalPoint {
  readonly x: number;
  readonly y: number;
}

/** An asset's editorial metadata. */
export interface AssetMetadata {
  /** Alt text per locale. */
  readonly altText: LocalizedValue;
  /** Taxonomy tag ids. */
  readonly tags: readonly string[];
  readonly focalPoint?: FocalPoint;
  /** Free-form custom values. */
  readonly fields?: Readonly<Record<string, unknown>>;
}

/** A metadata change (`assets.setMetadata`): only the keys sent change. */
export interface AssetMetadataPatch {
  /** Alt text per locale (the whole map). */
  readonly altText?: Readonly<Record<string, string>>;
  /** Tag ids (the whole set). */
  readonly tags?: readonly string[];
  readonly focalPoint?: FocalPoint;
  readonly fields?: Readonly<Record<string, unknown>>;
}

export type AssetIngestStatus = 'pending' | 'processing' | 'ready' | 'error';

/** What ingest filled from a model that no person has saved yet. */
export interface AssetAiSuggestions {
  /** Locales whose alt text a model wrote. */
  readonly altText?: readonly string[];
  /** Tag ids a model chose. */
  readonly tags?: readonly string[];
}

export interface Asset {
  readonly id: string;
  readonly status: AssetStatus;
  readonly file: AssetFile;
  readonly title: LocalizedValue;
  readonly description: LocalizedValue;
  readonly metadata: AssetMetadata;
  /** The folder it is filed in; absent at the library root. */
  readonly folderId?: string;
  /** Starts at 1 and goes up each time the file is replaced. */
  readonly version?: number;
  readonly createdAt?: string;
  readonly createdBy?: string;
  /** Present only while `status` is `archived`. */
  readonly archivedAt?: string;
  readonly rights?: AssetRights;
  /** SHA-256 of the bytes (hex), once ingested. */
  readonly contentHash?: string;
  /** Where ingest stands on the current file; absent when it never ran. */
  readonly ingestStatus?: AssetIngestStatus;
  /** Why the last ingest failed. */
  readonly ingestError?: string;
  /** The oldest other asset here with the same bytes. */
  readonly duplicateOf?: string;
  readonly aiSuggestions?: AssetAiSuggestions;
}

/** An asset search (`assets.search`): text, and filters that narrow it. */
export interface AssetSearchQuery {
  readonly q: string;
  /** 1..100, default 20. */
  readonly limit?: number;
  readonly kind?: AssetKind;
  readonly tag?: string;
  /** A folder id, or `root` for assets in no folder. */
  readonly folder?: string;
  readonly status?: AssetStatus | 'all';
}

/** Matches per value of each facet (each counted without its own filter). */
export interface AssetFacets {
  readonly kind: Readonly<Record<string, number>>;
  readonly tag: Readonly<Record<string, number>>;
  /** By folder id; `root` for assets in no folder. */
  readonly folder: Readonly<Record<string, number>>;
}

export interface AssetSearchPage {
  /** Best match first. */
  readonly items: Asset[];
  readonly total: number;
  readonly facets: AssetFacets;
}

/** What `assets.list` keeps and how it orders them. */
export interface AssetListQuery {
  readonly limit?: number;
  /** `nextCursor` from the previous page. */
  readonly cursor?: string;
  /** Only these assets, at most 100: a batch lookup by id (ids not in the space are left out). */
  readonly ids?: readonly string[];
  readonly kind?: AssetKind;
  /** An exact content type (`image/png`) or a family (`image/*`). */
  readonly mime?: string;
  /** A taxonomy tag id. */
  readonly tag?: string;
  /** A folder id, or `root` for assets in no folder. */
  readonly folder?: string;
  /** Omitted hides archived assets; `all` includes them. */
  readonly status?: AssetStatus | 'all';
  /** A file's SHA-256 (hex): the assets with exactly these bytes, once ingest has hashed them. */
  readonly contentHash?: string;
  readonly sort?: 'updatedAt' | 'createdAt' | 'size';
  readonly order?: 'asc' | 'desc';
}

/** What `assets.collections.assets` keeps; members come in the collection's order. */
export type CollectionAssetQuery = Omit<AssetListQuery, 'ids' | 'folder' | 'sort' | 'order'>;

export interface AssetPage {
  readonly items: Asset[];
  /** Present when there may be more: pass it as `cursor`. */
  readonly nextCursor?: string;
}

export interface AssetFolder {
  readonly id: string;
  readonly name: string;
  readonly parentId?: string;
  /** Materialized path of folder ids, e.g. `/a/b/`. */
  readonly path: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A created draft asset plus the presigned target the bytes are PUT to. */
export interface CreatedAsset {
  readonly asset: Asset;
  readonly upload: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
}

export interface CreateAssetInput {
  readonly fileName: string;
  readonly contentType: string;
  readonly title?: LocalizedValue;
  readonly description?: LocalizedValue;
  /** File it in this folder. */
  readonly folderId?: string;
}

/** A file at a public URL to make an asset of (`assets.createFromUrl`). */
export interface CreateAssetFromUrlInput {
  /** A public http(s) URL answering 2xx with the file; redirects are not followed. */
  readonly url: string;
  /** The stored file name; omitted, the URL path's last segment. */
  readonly fileName?: string;
  readonly title?: string;
  /** Alt text, kept as given (ingest suggests one only where it is empty). */
  readonly alt?: string;
  /** The locale of `title` and `alt`; omitted, the space's default. */
  readonly locale?: string;
  /** File it in this folder. */
  readonly folderId?: string;
}

/** What `assets.createFromUrl` answers. */
export interface AssetFromUrl {
  readonly asset: Asset;
  /** True when an asset here already held these bytes and was returned; nothing was created. */
  readonly deduplicated: boolean;
}

/** A named, ordered set of assets; an asset may be in any number of them. */
/** How many published entries carry a term: in all, and per content type. */
export interface TermUsage {
  readonly count: number;
  readonly byContentType: Readonly<Record<string, number>>;
}

/** What a tag or concept carries beside its label. */
export interface TermFields {
  /** URL slug, normalized; made from the label when omitted on create, kept when it changes. */
  readonly slug?: string;
  /** Plain text; `null` clears it. */
  readonly description?: string | null;
  /** Labels by locale (the whole set). The default locale's sets the term's own label. */
  readonly labels?: Readonly<Record<string, string>>;
}

export interface Tag {
  readonly id: string;
  /** The default-locale label. */
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  /** Labels in the space's other locales. */
  readonly labels: Readonly<Record<string, string>>;
}

export interface ConceptScheme {
  readonly id: string;
  readonly name: string;
}

export interface Concept {
  readonly id: string;
  readonly schemeId: string;
  /** The default-locale label. */
  readonly prefLabel: string;
  readonly broaderId: string | null;
  readonly slug: string;
  readonly description: string | null;
  readonly labels: Readonly<Record<string, string>>;
}

export interface AssetCollection {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly itemCount: number;
  readonly createdAt: string;
  readonly createdBy?: string;
  readonly updatedAt: string;
}

export interface AssetCollectionPage {
  readonly items: readonly AssetCollection[];
  readonly nextCursor?: string;
}

/** An expiring, revocable link to a published asset or a collection, for people without an account. */
export interface ShareLink {
  readonly id: string;
  readonly targetType: 'asset' | 'collection';
  readonly targetId: string;
  readonly expiresAt: string;
  readonly allowDownload: boolean;
  readonly hasPassword: boolean;
  readonly createdAt: string;
  readonly createdBy?: string;
  readonly revokedAt?: string;
  /** The URL to hand out, on the media origin. */
  readonly url?: string;
}

export interface CreateShareLinkInput {
  readonly targetType: 'asset' | 'collection';
  readonly targetId: string;
  /** ISO 8601, 5 minutes to 90 days from now. */
  readonly expiresAt: string;
  readonly allowDownload?: boolean;
  /** 8 to 256 characters; asked for before the page opens, never stored. */
  readonly password?: string;
}

/** A multipart upload started for a new draft asset. */
export interface MultipartUploadStarted {
  readonly asset: Asset;
  readonly upload: {
    readonly uploadId: string;
    /** Every part but the last has exactly this many bytes. */
    readonly partSize: number;
    readonly partCount: number;
  };
}

/** A multipart upload started to replace an asset's file; completing it commits `version`. */
export interface MultipartReplacementStarted extends MultipartUploadStarted {
  readonly version: number;
}

/** A signed URL for one part: PUT exactly `length` bytes; the response's ETag names the part. */
export interface SignedPart {
  readonly partNumber: number;
  readonly url: string;
  readonly length: number;
  readonly expiresAt: string;
}

/** A zip download being built; `downloadUrl` once `completed` (15 minutes; get it again for more). */
export interface AssetZip {
  readonly id: string;
  readonly status: 'pending' | 'running' | 'completed' | 'failed';
  readonly fileName: string;
  readonly fileCount?: number;
  readonly totalBytes?: number;
  readonly partsDone: number;
  readonly partCount?: number;
  readonly error?: string;
  readonly createdAt: string;
  readonly completedAt?: string;
  readonly expiresAt: string;
  readonly downloadUrl?: string;
}

export type ImageFit = 'clip' | 'crop' | 'fill' | 'max' | 'scale';
export type ImageFormat = 'auto' | 'jpg' | 'png' | 'webp' | 'avif';

/** What a rendition preset makes of an image. */
export interface AssetRenditionSpec {
  /** 1..4096. */
  readonly width?: number;
  /** 1..4096. */
  readonly height?: number;
  readonly fit?: ImageFit;
  readonly format?: ImageFormat;
  /** 1..100. */
  readonly quality?: number;
}

/** A named image preset of the space, served for every published image at `…/r-<name>/…`. */
export interface AssetRendition extends AssetRenditionSpec {
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateAssetRenditionInput extends AssetRenditionSpec {
  /** Lowercase letters, digits and dashes, up to 40; its URL segment is `r-<name>`. */
  readonly name: string;
}

/** A transform (`assets.transformUrl`); `crop` is anchored to the asset's focal point. */
export interface ImageTransform {
  /** 1..10000. */
  readonly width?: number;
  /** 1..10000. */
  readonly height?: number;
  readonly fit?: ImageFit;
  readonly format?: ImageFormat;
  /** 1..100. */
  readonly quality?: number;
}

export interface TransformedImage {
  readonly url: string;
  readonly transform: ImageTransform;
}

export interface CreateVideoAssetInput {
  readonly fileName: string;
  /** A `video/*` type. */
  readonly contentType: string;
  readonly title?: LocalizedValue;
  readonly description?: LocalizedValue;
  readonly maxDurationSeconds?: number;
}

/** A draft video asset and its one-time direct upload to the video host. */
export interface CreatedVideoAsset {
  readonly asset: Asset;
  readonly upload: {
    readonly videoId: string;
    /** POST the file here as multipart form data, in the field `fileField`. */
    readonly uploadUrl: string;
    readonly method: 'POST';
    readonly fileField: string;
  };
}

export type ModelTier = 'flagship' | 'balanced' | 'fast';

/** Token counts a model run used. */
export interface AiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface GenerateAltTextInput {
  /** Defaults to the space's default locale. */
  readonly locale?: string;
  /** Where or how the image is used, to steer the text. */
  readonly context?: string;
  /** Save it on the asset's metadata as well. */
  readonly apply?: boolean;
  /** Default `fast`. */
  readonly tier?: ModelTier;
}

export interface AltTextResult {
  readonly altText: string;
  readonly locale: string;
  readonly applied: boolean;
  readonly usage: AiUsage;
}

export interface AutoTagInput {
  /** Create the new tags and set every chosen tag on the asset. */
  readonly apply?: boolean;
  /** Default `fast`. */
  readonly tier?: ModelTier;
}

export interface AutoTagResult {
  /** Existing tag ids the model chose. */
  readonly tagIds: readonly string[];
  /** New tag names it suggested (created only with `apply`). */
  readonly newTags: readonly string[];
  readonly applied: boolean;
  readonly usage: AiUsage;
}

/** A file to upload as a new asset (`assets.upload`). */
export interface UploadAssetInput extends CreateAssetInput {
  readonly body: UploadBody;
}

/** A file replacement in progress: PUT the bytes to `upload.url`, then pass `commit` back. */
export interface AssetFileReplacement {
  readonly asset: Asset;
  readonly upload: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly commit: {
    readonly version: number;
    readonly fileName: string;
    readonly contentType: string;
  };
}

/** One file an asset has had (`assets.versions`). */
export interface AssetVersion {
  readonly version: number;
  /** `file.url` is a short-lived signed read URL. */
  readonly file: AssetFile;
  readonly contentHash?: string;
  /** When this file became the asset's, and who made it so. */
  readonly createdAt?: string;
  readonly createdBy?: string;
  readonly current: boolean;
  /** The file Delivery serves now. */
  readonly published: boolean;
  /** For a restore: the earliest version with the same file. */
  readonly restoredFrom?: number;
}

/** An asset's usage rights; dates are ISO-8601 with a zone. */
export interface AssetRights {
  readonly license?: string;
  readonly credit?: string;
  /** It is unpublished then, and its media answers 410. */
  readonly expiresAt?: string;
  /** Publishing is refused before then. */
  readonly embargoUntil?: string;
}

/** Environment document-ingestion settings and their editing revision. */
export interface DocumentTemplate {
  readonly version: number;
  readonly createMediaDrafts: boolean;
  readonly suggestTags: boolean;
  readonly describeDocument: boolean;
}

/** Extracted text, preview and embedded media from a single document page. */
export interface DocumentPage {
  readonly assetId: string;
  readonly version: number;
  readonly page: number;
  readonly pages: number;
  readonly text: string;
  readonly textMethod: 'native' | 'ocr';
  readonly status: 'partial' | 'complete';
  readonly documentStatus: 'processing' | 'partial' | 'complete';
  readonly firstPartialPage?: number;
  readonly preview: 'preview.png' | null;
  readonly previewUrl?: string;
  readonly media: readonly {
    readonly part: string;
    readonly assetId?: string;
    readonly sha256: string;
    readonly url: string;
  }[];
  readonly nextMediaOffset?: number;
  readonly warnings: readonly string[];
}

/** A bulk action over a selection of assets (`assets.bulk`). */
export type AssetBulkInput =
  | { readonly action: 'move'; readonly ids: readonly string[]; readonly folderId: string | null }
  | {
      readonly action: 'tag';
      readonly ids: readonly string[];
      readonly addTags?: readonly string[];
      readonly removeTags?: readonly string[];
    }
  | {
      readonly action: 'ingest' | 'publish' | 'unpublish' | 'archive';
      readonly ids: readonly string[];
    };

/** A durable bulk job; poll `bulkJobs.get` until `status` is no longer `running`. */
export interface BulkJob {
  readonly id: string;
  readonly action: string;
  readonly status: 'running' | 'completed' | 'cancelled';
  readonly totalItems: number;
  readonly totalChunks: number;
  readonly completedChunks: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly createdAt: string;
  readonly completedAt?: string;
}

/** A bulk job's per-item report: every failure, per chunk (`name`: an asset's title or file). */
export interface BulkJobReport {
  readonly job: BulkJob;
  readonly chunks: readonly {
    readonly chunkId: string;
    readonly status: string;
    readonly attempts: number;
    readonly itemCount: number;
    readonly failures: readonly {
      readonly id: string;
      readonly error: string;
      readonly name?: string;
    }[];
  }[];
}

export interface Webhook {
  readonly id: string;
  readonly url: string;
  readonly topics: readonly string[];
  readonly active: boolean;
  /** The one environment whose events it receives; `null` for every environment in the space. */
  readonly environmentId: string | null;
}

export interface CreateWebhookInput {
  readonly url: string;
  readonly topics: readonly string[];
  readonly secret: string;
  readonly active?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  /** `true`: every environment's events. Otherwise only the client's environment's. */
  readonly allEnvironments?: boolean;
}

/**
 * Omitted fields are kept. `allEnvironments: true` makes the hook space-wide, `false` scopes it to
 * the client's environment; omitted, its scope is unchanged.
 */
export type UpdateWebhookInput = Partial<CreateWebhookInput>;

/** One recorded attempt at a webhook, newest first in `webhooks.deliveries`. */
export interface WebhookDelivery {
  readonly id: number;
  readonly webhookId: string;
  readonly eventId: string;
  /** The event it carried, e.g. `entry.published` or `webhook.test` (absent on old records). */
  readonly eventType?: string;
  readonly status: 'success' | 'failed';
  readonly statusCode?: number;
  /** Which attempt this was (1 for the first). */
  readonly attempts: number;
  readonly error?: string;
  /** The delivery this one resent. */
  readonly resendOf?: number;
  readonly createdAt: string;
}

/** A test or resend, queued: its delivery shows up in `webhooks.deliveries` under `eventId`. */
export interface QueuedWebhookDelivery {
  readonly webhookId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly resendOf?: number;
}

export interface Release {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly status: ReleaseStatus;
  readonly createdAt: string;
  readonly publishedAt?: string;
}

/** A release as `releases.list()` returns it: with how many members it holds. */
export interface ReleaseSummary extends Release {
  readonly itemCount: number;
}

export interface ReleaseItem {
  readonly entityId: string;
  readonly action: ScheduledActionType;
  readonly [key: string]: unknown;
}

export interface ReleaseWithItems {
  readonly release: Release;
  readonly items: readonly ReleaseItem[];
}

export interface ScheduledAction {
  readonly id: string;
  readonly action: ScheduledActionType;
  readonly entityType: ScheduledEntityType;
  readonly entityId: string;
  readonly scheduledFor: string;
  readonly status: ScheduledActionStatus;
  readonly createdAt: string;
  readonly executedAt?: string;
  readonly error?: string;
}

/** Per-item outcome of a bulk operation. */
export interface BulkItemResult {
  readonly id: string;
  readonly ok: boolean;
  readonly error?: string;
}

export interface BulkSummary {
  readonly action: string;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly results: readonly BulkItemResult[];
}

export interface ApiKeySummary {
  readonly id: string;
  readonly kind: ApiKeyKind;
  readonly name?: string;
  readonly scopes: readonly string[];
  readonly revoked: boolean;
  readonly roleId?: string;
  readonly lastUsedAt?: string;
}

/** What a role lets its holders do with one content type (`*`: every type). */
export interface ContentGrant {
  readonly contentTypeApiId: string;
  /** `write` also grants `delete`; `publish` also grants `delete` and `unpublish`. */
  readonly actions: readonly ('read' | 'write' | 'publish' | 'lock')[];
  /** Finer actions the grant withholds. */
  readonly deniedActions?: readonly ('delete' | 'unpublish')[];
  /** Masked on read, refused on write. */
  readonly deniedFields?: readonly string[];
  /** Readable, refused on write. */
  readonly readOnlyFields?: readonly string[];
}

/** A role in the space: scopes plus per-content-type grants. Needs space:admin. */
export interface Role {
  readonly id: string;
  readonly spaceId: string;
  readonly name: string;
  readonly description?: string;
  readonly scopes: readonly string[];
  readonly contentGrants: readonly ContentGrant[];
  /** Set on the built-in roles seeded into every space. */
  readonly preset?: 'viewer' | 'approver' | 'editor' | 'manager' | 'admin';
  /** 1 when created, one more at each save: send it back as `expectedVersion`. */
  readonly version: number;
}

export interface RoleInput {
  readonly name: string;
  readonly description?: string;
  readonly scopes: readonly string[];
  readonly contentGrants?: readonly ContentGrant[];
}

export interface RoleUpdateInput extends RoleInput {
  /** The version you edited from: a save made since is a 409. Absent: saved over whatever is there. */
  readonly expectedVersion?: number;
}

export interface CreateApiKeyInput {
  readonly kind: ApiKeyKind;
  readonly name?: string;
  readonly scopes?: readonly string[];
  readonly roleId?: string;
}

export interface SpaceRef {
  readonly id: string;
  readonly name: string;
}

/** Which way a locale's text runs. */
export type TextDirection = 'ltr' | 'rtl';

/** What is set for one locale; absent keys take the defaults (delivered, the language's direction). */
export interface LocaleSettings {
  /** False: editors write and preview it, Delivery never serves it. Never the default locale. */
  readonly delivered?: boolean;
  readonly direction?: TextDirection;
}

/** A space's locales, each with its settings resolved. */
export interface SpaceLocales {
  readonly spaceId: string;
  readonly name: string;
  readonly defaultLocale: string;
  readonly locales: readonly string[];
  readonly fallbacks?: Readonly<Record<string, string | null>>;
  readonly localeSettings: Readonly<Record<string, Required<LocaleSettings>>>;
}

/**
 * `sample` installs sample content into the new space's first environment; `empty` doesn't.
 * `enterprise`, where the deployment offers it (`spaces.starters()`), installs a large demo brand
 * in the background: follow it with `spaces.starterInstall`.
 */
export type SpaceStarter = 'empty' | 'sample' | 'enterprise';

/** A starter as the deployment offers it, in the order a picker lists them. */
export interface SpaceStarterInfo {
  readonly id: SpaceStarter;
  readonly title: string;
  readonly description: string;
  /** Installs after the space is created, in the background, rather than before it returns. */
  readonly background: boolean;
}

/** Where a background starter install has got to. */
export interface StarterInstall {
  readonly install: string;
  readonly starter: string;
  /** The phase running now, or the last to run (1-based), of `steps`. */
  readonly step: number;
  readonly steps: number;
  readonly phase: string;
  readonly title: string;
  /** That phase's bulk job. */
  readonly jobId: string;
  readonly status: 'running' | 'completed' | 'failed';
  /** What failed in the phase that stopped the install. */
  readonly failures?: readonly { readonly id: string; readonly error: string }[];
}

export interface CreateSpaceInput {
  /** 1–64 letters, digits, `.`, `_` or `-`, starting with a letter or digit; never `versions`,
   *  `imports`, `plugins` or `dlq` (in any case), which the media bucket keeps for its own data. */
  readonly spaceId: string;
  readonly name: string;
  readonly defaultLocale: string;
  readonly locales?: readonly string[];
  readonly fallbacks?: Record<string, string | null>;
  /** Environments to create; defaults to `["main"]`. */
  readonly environments?: readonly string[];
  readonly starter?: SpaceStarter;
}

export interface CreatedSpace extends SpaceRef {
  readonly starter: SpaceStarter;
  /** What the sample starter holds once installed (absent for `empty`). */
  readonly installed?: {
    readonly contentTypes: number;
    readonly entries: number;
    readonly assets: number;
    readonly tags: number;
    readonly concepts: number;
    readonly releases: number;
  };
  /** A background install that has started (the `enterprise` starter only). */
  readonly installing?: {
    readonly install: string;
    readonly jobId: string;
    readonly steps: number;
  };
}

/** The raw token is returned exactly once; only its hash is stored. */
export interface CreatedApiKey {
  readonly id: string;
  readonly kind: ApiKeyKind;
  readonly token: string;
}

/** What `frontend.connect` mints: name the keys, bind them to a role, add a preview key. */
export interface ConnectFrontendInput {
  /** Labels the keys (`<name> (delivery)`, `<name> (preview)`). At most 100 characters. */
  readonly name?: string;
  /**
   * A custom role the delivery key reads as (its content grants narrow what it sees). Refused
   * (422) when the role holds any scope beyond `delivery:read` and `search:read`.
   */
  readonly roleId?: string;
  /** A custom role the preview key reads as; it may also hold `preview:read`. */
  readonly previewRoleId?: string;
  /** Also mint a preview key, for draft mode. */
  readonly preview?: boolean;
}

/** A key minted for a frontend: its raw token is in this answer only. */
export interface FrontendKey {
  readonly id: string;
  readonly token: string;
}

/**
 * Everything a frontend needs to read this space and environment: the keys (shown once), the
 * deployment's hosts when the api knows them, and each content type's preview URL.
 */
export interface FrontendConnection {
  readonly space: string;
  readonly environment: string;
  readonly deliveryKey: FrontendKey;
  readonly previewKey?: FrontendKey;
  /** The admin, the Delivery API's and the Preview API's origins. */
  readonly endpoints?: {
    readonly admin: string;
    readonly delivery: string;
    readonly preview: string;
  };
  readonly previewUrls: readonly {
    readonly contentType: string;
    readonly name: string;
    readonly urlTemplate: string | null;
  }[];
}

export interface Principal {
  readonly spaceId: string;
  readonly kind: string;
  readonly scopes: readonly string[];
  readonly subject?: string;
  readonly restricted: boolean;
}

/** An entry as Preview serves it: the latest saved version, drafts included. */
export interface PreviewEntry extends EntryAuthorship {
  readonly id: string;
  readonly contentType: string;
  readonly status: EntryStatus;
  readonly version: number;
  /** When the entry last changed. */
  readonly updatedAt?: string;
  /** Keyed by locale, or plain values when the list was read with `locale`. */
  readonly fields: Readonly<Record<string, unknown>>;
}

/** A page of the Preview list; pass `nextCursor` back as `cursor` for the next. */
export interface EntryPage {
  items: PreviewEntry[];
  /** Entries on this page. */
  total: number;
  nextCursor?: string;
}

/** The Preview list's parameters (`GET /preview/:space/:env/entries`). */
export interface EntryListQuery {
  readonly contentType?: string;
  readonly locale?: string;
  /** At most 100. */
  readonly limit?: number;
  /**
   * The previous page's `nextCursor`, with the same filters and order. It walks the list's own
   * order; in the default order an entry edited between two pages is never skipped.
   */
  readonly cursor?: string;
  /**
   * Entries to pass over before this page. The Preview list takes no offset, so the client walks
   * the cursor past them, a request per 100.
   *
   * @deprecated Page with `cursor` (the previous page's `nextCursor`).
   */
  readonly skip?: number;
  /** Sort keys, e.g. `-sys.updatedAt` or `fields.title`. */
  readonly order?: string;
  /** Full-text match over text fields. */
  readonly query?: string;
  /** Who created the entries: an actor id, or `me` for the caller (`sys.createdBy`). */
  readonly createdBy?: string;
  /** Who changed the entries last: an actor id, or `me` for the caller (`sys.updatedBy`). */
  readonly updatedBy?: string;
}

/** Maps source records onto one content type: target field apiId → source field name. */
export interface ImportMapping {
  readonly contentTypeApiId: string;
  readonly fields: Readonly<Record<string, string>>;
  /** The target field holding each record's source id; what makes a re-run update, not repeat. */
  readonly identityField?: string;
  /** Locale the values are written under; the space's default when absent. */
  readonly locale?: string;
}

export interface ImportInput {
  /** An id from `imports.sources()`: `csv`, `json` or `wxr`. */
  readonly source: string;
  /** The file's text. */
  readonly payload: string;
  readonly mapping: ImportMapping;
  /** Per source, e.g. `{ postType: 'page' }` for WXR. */
  readonly sourceOptions?: Readonly<Record<string, unknown>>;
  /** A record matching an existing entry: `skip` (the default), `update` or `fail`. */
  readonly conflicts?: 'skip' | 'update' | 'fail';
}

/** What an import would do, decided by the same planner that runs it. */
export interface ImportAnalysis {
  readonly contentTypeApiId: string;
  readonly locale: string;
  readonly records: number;
  readonly willCreate: number;
  readonly willUpdate: number;
  readonly willSkip: number;
  readonly invalid: number;
  /** Source fields nothing maps to: the data this import would drop. */
  readonly unmappedSourceFields: readonly string[];
  /** Blocking: required target fields with no source. */
  readonly missingRequiredFields: readonly string[];
  /** Blocking: target fields the content type doesn't define. */
  readonly unknownTargetFields: readonly string[];
  readonly warnings: readonly string[];
  readonly issues: readonly { externalId: string; messages: readonly string[] }[];
  readonly executable: boolean;
}

export interface ImportResult {
  readonly analysis: ImportAnalysis;
  readonly created: number;
  readonly updated: number;
  readonly skipped: number;
  readonly failed: readonly { externalId: string; message: string }[];
}

export interface StartedImport {
  readonly job: BulkJob;
  readonly analysis: ImportAnalysis;
}

export interface ManagementClientOptions {
  /** Base URL of the Management API, e.g. https://cms.example.com */
  readonly baseUrl: string;
  readonly space: string;
  readonly environment: string;
  /** CMA key or admin token. */
  readonly token: string;
  /** Override fetch (SSR/edge/tests). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * Echo the api's `x-cw-bookmark` so each request reads at least as fresh as the last response,
   * a write included, even from a read replica. Default `true`.
   */
  readonly readYourWrites?: boolean;
  /** A bookmark to start from, e.g. one another client's write returned. */
  readonly bookmark?: string;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Query = Record<string, string | number | undefined>;

/** An asset listing as query parameters: `ids` goes comma-separated. */
function assetListParams({ ids, ...rest }: AssetListQuery): Query {
  return { ...rest, ...(ids ? { ids: ids.join(',') } : {}) };
}

/** Creates a Management client bound to one space/environment. */
export function createManagementClient(opts: ManagementClientOptions) {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const root = opts.baseUrl.replace(/\/$/, '');
  const bookmarks = bookmarkTracker(opts.baseUrl, opts.bookmark, opts.readYourWrites !== false);
  const spaceBase = `${root}/spaces/${encodeURIComponent(opts.space)}`;
  const envBase = `${spaceBase}/environments/${encodeURIComponent(opts.environment)}`;
  const tplBase = (run: string, template: string) =>
    `${envBase}/migrations/runs/${encodeURIComponent(run)}/templates/${encodeURIComponent(template)}`;

  async function request<T>(
    method: Method,
    url: string,
    body?: unknown,
    query?: Query,
  ): Promise<T> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
    const full = `${url}${qs.size ? `?${qs}` : ''}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${opts.token}`,
      ...bookmarks.headersFor(full),
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await doFetch(full, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Before the status check: an error response's bookmark is as current as any other's.
    bookmarks.record(res);
    if (!res.ok) {
      const detail = await res.json().catch(() => undefined);
      throw new ManagementError(
        res.status,
        `Management request failed: ${res.status} ${method} ${full}`,
        detail,
      );
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  const get = <T>(url: string, query?: Query) => request<T>('GET', url, undefined, query);
  const post = <T>(url: string, body?: unknown) => request<T>('POST', url, body);
  const put = <T>(url: string, body?: unknown) => request<T>('PUT', url, body);
  const patch = <T>(url: string, body?: unknown) => request<T>('PATCH', url, body);
  const del = <T>(url: string, query?: Query) => request<T>('DELETE', url, undefined, query);

  const shareLinkPage = (
    options: {
      targetType?: 'asset' | 'collection';
      targetId?: string;
      includeInactive?: boolean;
      cursor?: string;
      limit?: number;
    } = {},
  ) =>
    get<{ items: ShareLink[]; nextCursor?: string }>(`${envBase}/share-links`, {
      ...options,
      includeInactive: options.includeInactive ? 'true' : undefined,
    });
  const items = async <T>(p: Promise<{ items: T[] }>): Promise<T[]> => (await p).items;

  /** Every item of a cursor-paged list, a page at a time as the loop asks for more. */
  async function* pages<T>(
    first: string | undefined,
    page: (cursor: string | undefined) => Promise<{ items: readonly T[]; nextCursor?: string }>,
  ): AsyncGenerator<T, void, undefined> {
    const seen = new Set<string>(first ? [first] : []);
    let cursor = first;
    for (;;) {
      const res = await page(cursor);
      yield* res.items;
      if (!res.nextCursor) return;
      // A cursor that comes back again would page forever; the server never does that.
      if (seen.has(res.nextCursor)) {
        throw new Error(`Management API returned cursor ${res.nextCursor} twice`);
      }
      seen.add(res.nextCursor);
      cursor = res.nextCursor;
    }
  }

  const e = encodeURIComponent;

  const entryPage = (query: EntryListQuery) =>
    get<EntryPage>(`${root}/preview/${e(opts.space)}/${e(opts.environment)}/entries`, {
      content_type: query.contentType,
      locale: query.locale,
      limit: query.limit,
      cursor: query.cursor,
      order: query.order,
      query: query.query,
      'sys.createdBy': query.createdBy,
      'sys.updatedBy': query.updatedBy,
    });

  async function listEntries(query: EntryListQuery = {}): Promise<EntryPage> {
    // The Preview list refuses an offset (a cursor walks keys), so a `skip` is walked here: pages
    // of up to 100 are read and dropped until that many entries are behind the cursor.
    const { skip, ...rest } = query;
    let cursor = rest.cursor;
    const seen = new Set<string>();
    for (let left = cursor ? 0 : (skip ?? 0); left > 0; ) {
      const page = await entryPage({ ...rest, cursor, limit: Math.min(left, 100) });
      if (!page.nextCursor) return { items: [], total: 0 };
      // A cursor that comes back again would walk forever; the server never does that.
      if (seen.has(page.nextCursor)) {
        throw new Error(`Management API returned cursor ${page.nextCursor} twice`);
      }
      seen.add(page.nextCursor);
      left -= page.items.length;
      cursor = page.nextCursor;
    }
    return entryPage({ ...rest, cursor });
  }

  /** A signed URL may be root-relative (a deployment without MEDIA_BASE_URL): resolve it here. */
  const absolute = (url: string) => (/^https?:\/\//.test(url) ? url : `${root}${url}`);
  /** A signed URL without its query: the signature is a write capability, never for a log. */
  const unsigned = (url: string) => url.split('?')[0];

  /**
   * Sends a file to storage the way its size needs: up to {@link SINGLE_UPLOAD_MAX_BYTES} through
   * `single`'s signed PUT (then `done`), above it in the parts `parts` starts, each retried on its
   * own and signed again on each attempt, then completed. A failed or aborted multipart upload is
   * aborted on the server too. A single PUT stores once: a retry answered 412 found the bytes of
   * an earlier attempt whose answer was lost, so it counts as stored.
   */
  const transfer = async <T>(
    body: UploadBody,
    uploadOpts: UploadOptions,
    steps: {
      single: () => Promise<{
        url: string;
        headers: Readonly<Record<string, string>>;
        done: () => Promise<T>;
      }>;
      parts: (
        size: number,
      ) => Promise<{ assetId: string; uploadId: string; partSize: number; partCount: number }>;
    },
  ): Promise<T> => {
    const total = sizeOf(body);
    const sleep = uploadOpts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    // A PUT to storage is always worth another try (a part's URL is signed again); the api's own
    // refusal (a 4xx but a timeout or a rate limit: a 409 lost race, a 422) won't change on its own.
    const transfers = new WeakSet<object>();
    const retry = <R>(fn: () => Promise<R>) =>
      withRetry(fn, {
        attempts: uploadOpts.attempts ?? 4,
        sleep,
        ...(uploadOpts.signal ? { signal: uploadOpts.signal } : {}),
        retryable: (err) =>
          !(err instanceof ManagementError) ||
          transfers.has(err) ||
          err.status >= 500 ||
          err.status === 408 ||
          err.status === 429,
      });
    const putBytes = async (
      url: string,
      bytes: Blob | Uint8Array,
      headers: Readonly<Record<string, string>> = {},
    ) =>
      doFetch(absolute(url), {
        method: 'PUT',
        headers,
        body: bytes as BodyInit,
        ...(uploadOpts.signal ? { signal: uploadOpts.signal } : {}),
      });
    const failed = (res: Response, url: string) => {
      const err = new ManagementError(
        res.status,
        `Upload failed: ${res.status} PUT ${unsigned(url)}`,
      );
      transfers.add(err);
      return err;
    };
    if (total <= SINGLE_UPLOAD_MAX_BYTES) {
      const target = await steps.single();
      uploadOpts.onProgress?.({ loaded: 0, total, partsDone: 0, partCount: 1 });
      let attempt = 0;
      await retry(async () => {
        // Counted before the PUT: an attempt whose answer never came (the connection dropped
        // after R2 stored the bytes) rejects here, and its retry's 412 is those bytes.
        const retried = attempt++ > 0;
        const res = await putBytes(target.url, sliceOf(body, 0, total), target.headers);
        if (res.ok || (retried && res.status === 412)) return;
        // On the first attempt, 412 means the key held bytes before this upload: no retry helps.
        if (res.status === 412)
          throw new ManagementError(
            412,
            `Upload refused: PUT ${unsigned(target.url)} already stored a file`,
          );
        throw failed(res, target.url);
      });
      uploadOpts.onProgress?.({ loaded: total, total, partsDone: 1, partCount: 1 });
      return target.done();
    }
    const { assetId, uploadId, partSize, partCount } = await steps.parts(total);
    const base = `${envBase}/assets/${e(assetId)}/uploads/${e(uploadId)}`;
    let loaded = 0;
    let partsDone = 0;
    uploadOpts.onProgress?.({ loaded, total, partsDone, partCount });
    try {
      const numbers = Array.from({ length: partCount }, (_, i) => i + 1);
      const parts = await inPool(
        numbers.map((n) => async () => {
          const etag = await retry(async () => {
            // Signed again on each attempt: a URL lives 15 minutes, a retry may outlast it.
            const [signed] = (
              await post<{ parts: SignedPart[] }>(`${base}/parts`, { partNumbers: [n] })
            ).parts;
            if (!signed) throw new Error(`part ${n} was not signed`);
            const res = await putBytes(
              signed.url,
              sliceOf(body, (n - 1) * partSize, signed.length),
            );
            // 404: the upload is gone (aborted, or completed); signing the part again can't help.
            if (res.status === 404)
              throw new ManagementError(404, `Upload gone: PUT ${unsigned(signed.url)}`);
            if (!res.ok) throw failed(res, signed.url);
            const tag = res.headers.get('etag');
            if (!tag) throw new Error(`part ${n} came back without an ETag`);
            return tag;
          });
          partsDone += 1;
          loaded += Math.min(partSize, total - (n - 1) * partSize);
          uploadOpts.onProgress?.({ loaded, total, partsDone, partCount });
          return { partNumber: n, etag };
        }),
        uploadOpts.concurrency ?? 4,
      );
      return await retry(() => post<T>(`${base}/complete`, { parts }));
    } catch (err) {
      await del<void>(base).catch(() => undefined);
      throw err;
    }
  };

  return {
    /**
     * The newest `x-cw-bookmark` this client has seen (or was given), sent with its next request.
     * Pass it on, e.g. from a server action to the browser's preview client, so that client reads
     * this client's writes. Assigning replaces it, `undefined` clears it, and a value that isn't a
     * D1 bookmark is dropped. Always `undefined` with `readYourWrites: false`.
     */
    get bookmark(): string | undefined {
      return bookmarks.current;
    },
    set bookmark(value: string | undefined) {
      bookmarks.current = value;
    },

    /** Who am I: the principal resolved from this client's token. */
    me: () => get<Principal>(`${root}/auth/me`),

    approvals: {
      /**
       * How many items wait on a decision, uncapped, counting only content types this token may
       * read.
       */
      count: () => get<PendingApprovalsCount>(`${envBase}/approvals/count`),
    },

    moderationHolds: {
      /** Holds newest first; `status: 'open'` lists those waiting on a decision. */
      list: (query: { status?: ModerationHold['status']; entryId?: string } = {}) =>
        items(get<{ items: ModerationHold[] }>(`${envBase}/moderation-holds`, query)),
      /**
       * Overrides moderation: publishes the held version again and closes the hold. A 409 when
       * it was already decided, or the entry was edited after it was held. Needs publish.
       */
      republish: (id: string, opts: { readonly note?: string } = {}) =>
        post<ModerationDecision>(`${envBase}/moderation-holds/${e(id)}/republish`, opts),
      /** Closes the hold; the entry stays unpublished. A 409 when it was published again since. */
      keep: (id: string, opts: { readonly note?: string } = {}) =>
        post<ModerationDecision>(`${envBase}/moderation-holds/${e(id)}/keep`, opts),
    },

    contentTypes: {
      list: () => items(get<{ items: ContentType[] }>(`${envBase}/content-types`)),
      get: (apiId: string) => get<ContentType>(`${envBase}/content-types/${e(apiId)}`),
      /**
       * Creates a content type, or revises the one with this `apiId` (a new draft version). A
       * revision sends the whole definition: with `expectedVersion` (the `version` you read, 0 to
       * create only), a save made since is a 409 and nothing is saved.
       */
      create: (draft: ContentTypeDraft, opts: { readonly expectedVersion?: number } = {}) =>
        post<ContentType>(`${envBase}/content-types`, { ...draft, ...opts }),
      publish: (apiId: string) =>
        post<ContentType>(`${envBase}/content-types/${e(apiId)}/published`),
      /** Entries per content type, by status, from one grouped count. */
      entryCounts: () =>
        items(get<{ items: ContentTypeEntryCounts[] }>(`${envBase}/content-types/entry-counts`)),
      /**
       * The distinct values a scalar field (or list of Symbols) holds across the type's entries,
       * each with its count: booleans, then numbers, then strings. Pass `nextCursor` back as
       * `cursor` for the next page.
       */
      fieldValues: (
        apiId: string,
        field: string,
        opts: { locale?: string; limit?: number; cursor?: string } = {},
      ) =>
        get<FieldValuesPage>(
          `${envBase}/content-types/${e(apiId)}/fields/${e(field)}/values`,
          opts,
        ),
      /** What depends on a content type: why `delete` would be refused. */
      dependents: (apiId: string) =>
        get<ContentTypeDependents>(`${envBase}/content-types/${e(apiId)}/dependents`),
      /**
       * Deletes a content type; a 409 names what still depends on it.
       * `purgeEntries` deletes its entries too, as a bulk job (`{ deleted: false, job }`): the
       * type goes when the job completes cleanly.
       */
      delete: (apiId: string, o: { readonly purgeEntries?: boolean } = {}) =>
        del<ContentTypeDeletion>(`${envBase}/content-types/${e(apiId)}`, {
          purge_entries: o.purgeEntries ? 'true' : undefined,
        }),
      /** Copies the definition under a new apiId and name, as a draft with no entries. */
      clone: (apiId: string, to: { readonly apiId: string; readonly name: string }) =>
        post<ContentType>(`${envBase}/content-types/${e(apiId)}/clone`, to),
      /**
       * Sets (or, with `null`, clears) the type's preview URL template alone, leaving the rest of
       * its definition as it is. Needs content:manage, and read on the type to set one.
       */
      setPreview: (apiId: string, urlTemplate: string | null) =>
        put<ContentType>(`${envBase}/content-types/${e(apiId)}/preview`, { urlTemplate }),
    },

    /**
     * Blocks from code: the component manifests pages are composed from. Pushing needs
     * content:manage; dry-run first, then push with the dry run's `previousVersion`.
     */
    blockCatalog: {
      /** The catalog in force; 404 before the first push. */
      get: () => get<BlockCatalog>(`${envBase}/block-catalog`),
      /** One past version. */
      version: (version: number) =>
        get<BlockCatalog>(`${envBase}/block-catalog/versions/${e(String(version))}`),
      /** Versions newest first, without their blocks. */
      versions: async (o: { readonly limit?: number; readonly before?: number } = {}) =>
        (await get<{ items: BlockCatalogSummary[] }>(`${envBase}/block-catalog/versions`, { ...o }))
          .items,
      /** 422 naming each manifest problem; 409 for a stale version or a block entries still use. */
      push: (input: BlockCatalogPushInput) =>
        post<BlockCatalogPush>(`${envBase}/block-catalog`, input),
      /** Entries using each block, per content type. */
      usage: () => get<BlockCatalogUsage>(`${envBase}/block-catalog/usage`),
    },

    /**
     * What admins allow of the block catalog, per target and per slot: only ever narrower than
     * the code. Every entry save is held to it. Setting it needs content:manage.
     */
    blockConfig: {
      /** The config in force; version 0 and empty before the first set. */
      get: () => get<BlockConfig>(`${envBase}/block-config`),
      /** Replaces the whole config. 422 for a widening or an unknown name; 409 for a stale version. */
      set: (input: BlockConfigSetInput) => put<BlockConfigSet>(`${envBase}/block-config`, input),
      /** The rules every target and slot follows once the config is laid over the code. */
      effective: () => get<EffectiveBlockRules>(`${envBase}/block-config/effective`),
    },

    /**
     * The space's AI settings, per capability: on or off, its model tier and the guidance added
     * to its prompt. The space's, whatever environment the client is for. Reading needs
     * preview:read; setting needs space:admin.
     */
    aiSettings: {
      /** The settings in force; version 0, everything on, before the first set. */
      get: () => get<AiSettings>(`${spaceBase}/ai-settings`),
      /**
       * Sets the capabilities named. 422 for an unknown capability or tier, or guidance over 2000
       * characters; 409 for a stale version (`isConflict`; `error.details.version` is the version in force).
       */
      set: (input: AiSettingsSetInput) => put<AiSettingsSet>(`${spaceBase}/ai-settings`, input),
      /**
       * This environment's latest search reindex, or null: turning `search` on or off starts one
       * in every environment (content:manage). Poll it while `status` is `running`.
       */
      searchReindexJob: async () =>
        (await get<{ job: BulkJob | null }>(`${envBase}/search/reindex-job`)).job,
    },

    /**
     * This environment's AI projects: reusable contexts for AI work (instructions, a writer and
     * a reader persona, reference files). Reading needs content:write; writing content:manage;
     * the default space:admin, as does changing or deleting the project that is the default.
     */
    aiProjects: {
      /** Every project, by name, with its references as pinned. */
      list: async () => (await get<{ items: AiProjectSummary[] }>(`${envBase}/ai-projects`)).items,
      /** One project, each reference with its text status. */
      get: (id: string) => get<AiProject>(`${envBase}/ai-projects/${e(id)}`),
      /**
       * Creates a project. 409 for a name another project has; 404 for a reference you can't
       * read; 422 `reference_not_text` for one that isn't a document or recording.
       */
      create: (input: AiProjectInput) => post<AiProject>(`${envBase}/ai-projects`, input),
      /**
       * Replaces every editable part at the version you read (409 for a stale one, `isConflict`).
       * The default needs space:admin.
       */
      update: (id: string, input: AiProjectInput & { readonly expectedVersion: number }) =>
        put<{ project: AiProject; unchanged: boolean }>(`${envBase}/ai-projects/${e(id)}`, input),
      /** Deletes a project. 409 `project_in_use` while an AI action or a schedule names it. */
      delete: (id: string, opts: { version?: number } = {}) =>
        del<void>(`${envBase}/ai-projects/${e(id)}`, { version: opts.version }),
      /** Sets the environment's default project, or clears it with null (space:admin). */
      setDefault: (projectId: string | null, opts: { expectedVersion?: number } = {}) =>
        put<{ projectId: string | null; unchanged: boolean }>(`${envBase}/ai-projects/default`, {
          projectId,
          ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
        }),
      /**
       * One page of a reference's text at its pinned version (also needs assets:read). Pass the
       * page's `nextOffset` back as `offset` to read on.
       */
      readReference: (
        id: string,
        assetId: string,
        opts: { offset?: number; limit?: number } = {},
      ) =>
        get<AiReferencePage>(`${envBase}/ai-projects/${e(id)}/references/${e(assetId)}/text`, {
          offset: opts.offset,
          limit: opts.limit,
        }),
      /** Retries reading a reference's text after `media_off`, `budget` or `failed`. */
      extract: (id: string, assetId: string) =>
        post<{
          assetId: string;
          version: number;
          outcome: 'started' | 'running';
          status: AiReferenceStatus;
        }>(`${envBase}/ai-projects/${e(id)}/references/${e(assetId)}/extract`),
      /**
       * Records what became of a proposal a call made in the project (the production signal):
       * `accepted` as proposed, `edited` with how much changed (`small` under a tenth of it,
       * `medium` under two fifths, `large`), or `discarded`. A count; send no content.
       */
      recordOutcome: (
        id: string,
        report: {
          readonly capability:
            | 'drafting'
            | 'layout'
            | 'assistant'
            | 'field-assist'
            | 'translation'
            | 'agents';
          readonly outcome: 'accepted' | 'edited' | 'discarded';
          readonly edit?: 'small' | 'medium' | 'large';
        },
      ) => post<void>(`${envBase}/ai-projects/${e(id)}/outcomes`, report),
    },

    /** Navigation menus: delivery data a front end renders (content:manage to change them). */
    menus: {
      list: async () => (await get<{ items: MenuSummary[] }>(`${envBase}/menus`)).items,
      get: (id: string) => get<Menu>(`${envBase}/menus/${e(id)}`),
      /** Each item as Delivery would resolve it now, or why it is dropped. */
      preview: (id: string, o: { readonly locale?: string } = {}) =>
        get<{ menu: Menu; locale: string; items: MenuItemPreview[] }>(
          `${envBase}/menus/${e(id)}/preview`,
          { locale: o.locale },
        ),
      /** The menu by handle as Delivery serves it now (published entries only), with your grants. */
      resolve: (handle: string, o: { readonly locale?: string } = {}) =>
        get<ResolvedMenu>(`${envBase}/menus/resolve/${e(handle)}`, { locale: o.locale }),
      /** 409 for a taken handle; 422 naming each bad item. */
      create: (input: MenuInput) => post<Menu>(`${envBase}/menus`, input),
      /** `items` replaces the whole tree; with `revision`, a save made since is a 409. */
      update: (id: string, changes: Partial<MenuInput> & { readonly revision?: number }) =>
        patch<Menu>(`${envBase}/menus/${e(id)}`, changes),
      /** Moves an item (and everything under it) to `index` under `parentId` (null: the top). */
      moveItem: (
        id: string,
        move: {
          readonly itemId: string;
          readonly parentId: string | null;
          readonly index: number;
          readonly revision?: number;
        },
      ) => post<Menu>(`${envBase}/menus/${e(id)}/move`, move),
      delete: (id: string, o: { readonly revision?: number } = {}) =>
        del<void>(`${envBase}/menus/${e(id)}`, { revision: o.revision }),
    },
    /**
     * Saved views of the entries list: yours and the space's shared ones. Another person's
     * personal view, or one your role can't see, is a 404; anything shared needs content:manage.
     */
    savedViews: {
      list: async (o: { readonly contentType?: string } = {}) =>
        (
          await get<{ items: SavedView[] }>(`${envBase}/saved-views`, {
            content_type: o.contentType,
          })
        ).items,
      get: (id: string) => get<SavedView>(`${envBase}/saved-views/${e(id)}`),
      /** One page of the view's entries, with your own grants and hidden fields applied. */
      run: (
        id: string,
        o: { readonly limit?: number; readonly cursor?: string; readonly locale?: string } = {},
      ) => get<SavedViewRun>(`${envBase}/saved-views/${e(id)}/entries`, { ...o }),
      /** 422 naming each bad part of the query; 403 for a shared view without content:manage. */
      create: (input: SavedViewInput) => post<SavedView>(`${envBase}/saved-views`, input),
      /** `query` replaces the whole query; with `revision`, a save made since is a 409. */
      update: (
        id: string,
        changes: Partial<Omit<SavedViewInput, 'contentTypeApiId'>> & { readonly revision?: number },
      ) => patch<SavedView>(`${envBase}/saved-views/${e(id)}`, changes),
      delete: (id: string, o: { readonly revision?: number } = {}) =>
        del<void>(`${envBase}/saved-views/${e(id)}`, { revision: o.revision }),
    },
    /**
     * App operations: what installed plugins offer by name. `invoke` calls a sync operation and
     * `start` an async one (both answer 403 without the scope an operation requires, 422 for
     * input off its schema); a sync call is 502 when the plugin fails, and an async one's job
     * says `failed`. `start` is 409 while ten jobs are pending or running in the environment.
     */
    apps: {
      operations: () => get<{ items: AppOperation[] }>(`${envBase}/apps/operations`),
      invoke: <T = unknown>(
        plugin: string,
        operation: string,
        input: Readonly<Record<string, unknown>> = {},
      ) => post<{ output: T }>(`${envBase}/apps/${e(plugin)}/operations/${e(operation)}`, input),
      start: <T = unknown>(
        plugin: string,
        operation: string,
        input: Readonly<Record<string, unknown>> = {},
      ) =>
        post<{ job: AppOperationJob<T> }>(
          `${envBase}/apps/${e(plugin)}/operations/${e(operation)}`,
          input,
        ),
      job: <T = unknown>(id: string) => get<AppOperationJob<T>>(`${envBase}/apps/jobs/${e(id)}`),
      jobs: () => get<{ items: AppOperationJob[] }>(`${envBase}/apps/jobs`),
    },
    /**
     * Site migration: bring a published website in as structured content. Running a step needs
     * `migration:run`; reading a run needs `migration:run` or `content:manage`.
     */
    migrations: {
      /** Nothing is fetched yet. 422 for a malformed source or a private, loopback or link-local URL. */
      create: (input: MigrationRunInput) => post<MigrationRun>(`${envBase}/migrations/runs`, input),
      /** Newest first. */
      list: (o: { readonly limit?: number } = {}) =>
        get<{ items: MigrationRun[] }>(`${envBase}/migrations/runs`, { ...o }),
      /** The run, its page counts by stage, and its templates. */
      get: (id: string) => get<MigrationRunView>(`${envBase}/migrations/runs/${e(id)}`),
      /** Adds the pages the source takes (only new URLs); 503 while robots.txt can't be read. */
      inventory: (id: string) =>
        post<MigrationRun>(`${envBase}/migrations/runs/${e(id)}/inventory`),
      /** One bounded batch: call again while `more` is true. */
      fetchPages: (id: string, o: { readonly limit?: number } = {}) =>
        post<MigrationFetchResult>(`${envBase}/migrations/runs/${e(id)}/fetch`, o),
      /** Groups fetched pages into templates by structure, replacing any earlier grouping. */
      cluster: (id: string, o: { readonly threshold?: number } = {}) =>
        post<MigrationRunView>(`${envBase}/migrations/runs/${e(id)}/cluster`, o),
      /** One page of the run's pages; pass `nextCursor` back as `cursor`. */
      pages: (
        id: string,
        o: {
          readonly stage?: MigrationPageStage;
          readonly template?: string;
          readonly limit?: number;
          readonly cursor?: string;
        } = {},
      ) =>
        get<{ items: MigrationPage[]; nextCursor?: string }>(
          `${envBase}/migrations/runs/${e(id)}/pages`,
          { ...o },
        ),
      /** Largest first. */
      templates: (id: string) =>
        get<{ items: MigrationTemplate[] }>(`${envBase}/migrations/runs/${e(id)}/templates`),
      /** One template, with the `reviewDigest` that `approve` takes. */
      template: (run: string, template: string) =>
        get<MigrationTemplate>(`${tplBase(run, template)}`),
      /** The content type its pages become; nothing is created until it is approved. */
      proposeModel: (run: string, template: string, model: ContentTypeDraft) =>
        post<MigrationTemplate>(`${tplBase(run, template)}/proposal`, { model }),
      /** The import script as text (null before one is written). */
      script: (run: string, template: string) =>
        get<{ script: string | null; sha256: string | null }>(`${tplBase(run, template)}/script`),
      /** Stores a new version (at most 256 KiB); it isn't run here. */
      setScript: (run: string, template: string, script: string) =>
        put<MigrationTemplate>(`${tplBase(run, template)}/script`, { script }),
      /** Runs the script (or `script`) on the samples or up to five pages; outputs resolved. */
      tryScript: (
        run: string,
        template: string,
        o: { readonly script?: string; readonly pageIds?: readonly string[] } = {},
      ) => post<MigrationTryResult>(`${tplBase(run, template)}/try`, o),
      /**
       * Needs `content:manage`: creates the content type and approves the template. `reviewed` is
       * the `reviewDigest` you read; a template changed since is a 409. `signalled` says whether
       * the run's driver was told.
       */
      approve: (run: string, template: string, reviewed: string) =>
        post<{
          template: MigrationTemplate;
          signalled: boolean;
          /** Why the driver wasn't told: approve again to retry an `unreachable` one. */
          reason?: 'no-driver' | 'driver-finished' | 'unreachable';
        }>(`${tplBase(run, template)}/approve`, { reviewed }),
      /**
       * Needs `content:manage`: an approved template goes back to `authoring`, to be changed and
       * approved again over the content type it holds. `reviewed` is the `reviewDigest` you read
       * (409 for another). Its pages, entries and type stay as they are.
       */
      reopen: (run: string, template: string, reviewed: string) =>
        post<MigrationTemplate>(`${tplBase(run, template)}/reopen`, { reviewed }),
      /** At most 10 pages a call; go on with `after: next` while `more`. */
      transform: (
        run: string,
        template: string,
        o: { readonly limit?: number; readonly after?: string } = {},
      ) => post<MigrationTransformResult>(`${tplBase(run, template)}/transform`, o),
      /** Needs `content:write` and `assets:write` too. At most 10 pages a call; again while `more`. */
      load: (
        run: string,
        template: string,
        o: { readonly limit?: number; readonly includeNeedsFix?: boolean } = {},
      ) => post<MigrationLoadResult>(`${tplBase(run, template)}/load`, o),
      /** Needs `content:write` too. Go on with `after: next` until it is absent. */
      relink: (run: string, o: { readonly limit?: number; readonly after?: string } = {}) =>
        post<MigrationRelinkResult>(`${envBase}/migrations/runs/${e(run)}/relink`, o),
      /** Needs `content:manage`. Old paths to new, safe to repeat. */
      redirects: (run: string, o: { readonly template?: string } = {}) =>
        post<MigrationRedirectsResult>(`${envBase}/migrations/runs/${e(run)}/redirects`, o),
      /**
       * Needs `content:publish`. Publishes a batch now, or adds it to a release (`viaRelease`);
       * go on with `after: next`. For a started run, use `approvePublish`.
       */
      publish: (
        run: string,
        o: MigrationPublishTarget & {
          readonly template?: string;
          readonly limit?: number;
          readonly after?: string;
        } = {},
      ) => post<MigrationPublishResult>(`${envBase}/migrations/runs/${e(run)}/publish`, o),
      /** Runs the whole migration in the engine, acting for you. `started` is false when it was. */
      start: (run: string) =>
        post<{ started: boolean }>(`${envBase}/migrations/runs/${e(run)}/start`),
      /**
       * Needs `content:publish`: the started run's driver publishes once its pages are loaded. A run
       * takes one go-ahead: sending yours again is safe (and needed after `signalled: false`), any
       * other is a 409 whose `details.reason` is `go_ahead_taken`.
       */
      approvePublish: (run: string, o: MigrationPublishTarget = {}) =>
        post<{
          accepted: true;
          /** Whether the run's driver was told. */
          signalled: boolean;
          reason?: 'unreachable';
        }>(`${envBase}/migrations/runs/${e(run)}/publish-approval`, o),
    },
    /** Redirects: delivery data a front end applies (content:manage to change them). */
    redirects: {
      /** By source; `q` searches source, destination and note. */
      list: (o: { q?: string; limit?: number; cursor?: string } = {}) =>
        get<{ items: Redirect[]; nextCursor?: string }>(`${envBase}/redirects`, { ...o }),
      get: (id: string) => get<Redirect>(`${envBase}/redirects/${e(id)}`),
      /** Refused (422) for a source already redirected, a loop, or past the cap. */
      create: (input: RedirectInput) => post<RedirectWrite>(`${envBase}/redirects`, input),
      /** Fields left out keep their value; `null` clears locale or note. */
      update: (id: string, changes: Partial<RedirectInput>) =>
        patch<RedirectWrite>(`${envBase}/redirects/${e(id)}`, changes),
      delete: (id: string) => del<void>(`${envBase}/redirects/${e(id)}`),
      /** All or nothing, up to 1,000 rows; a source already redirected is updated. */
      import: (input: {
        format: 'csv' | 'json';
        data: string | readonly RedirectInput[];
        dryRun?: boolean;
      }) =>
        post<{
          dryRun: boolean;
          created: number;
          updated: number;
          unchanged: number;
          chains: RedirectChain[];
        }>(`${envBase}/redirects/import`, input),
      /** What a path resolves to among the enabled redirects, or null. */
      resolve: async (path: string, o: { locale?: string } = {}) => {
        try {
          return await get<{ redirect: Redirect; status: number; location: string }>(
            `${envBase}/redirects/resolve`,
            { path, ...o },
          );
        } catch (err) {
          if (err instanceof ManagementError && err.status === 404) return null;
          throw err;
        }
      },
      /** Loops, chains and duplicate sources across the whole set. */
      analyze: () =>
        get<{
          loops: string[][];
          chains: RedirectChain[];
          duplicates: { key: string; ids: string[] }[];
          count: number;
          max: number;
        }>(`${envBase}/redirects/analysis`),
      /** Points every redirect that ends a chain straight at where its chain ends. */
      collapseChains: () => post<{ updated: number }>(`${envBase}/redirects/collapse-chains`),
    },

    entries: {
      /**
       * One page of entries as they are now, drafts included, from the Preview API (the same
       * origin): `total` counts this page; pass `nextCursor` back as `cursor` for the next.
       */
      list: listEntries,
      /**
       * Every entry the query matches, following `nextCursor` a page (`limit`) at a time as the
       * loop asks for more: `for await (const entry of cma.entries.iterate({ contentType })) …`.
       */
      iterate: (query: EntryListQuery = {}): AsyncGenerator<PreviewEntry, void, undefined> =>
        pages(query.cursor, (cursor) =>
          listEntries(cursor ? { ...query, cursor, skip: undefined } : query),
        ),
      create: (input: { contentTypeApiId: string; fields: EntryFields }) =>
        post<EntryView>(`${envBase}/entries`, input),
      get: (id: string) => get<EntryView>(`${envBase}/entries/${e(id)}`),
      /**
       * Locked regions: parts of an entry's blocks editors can't restructure. Every save is held to
       * them (422 `region_locked`, `region_frozen`). Setting them needs the `lock` action on the
       * entry's type, for locking and unlocking alike, and makes no version.
       */
      blockLocks: {
        /** The entry's locks, and which are stale. */
        get: (id: string) => get<EntryBlockLocks>(`${envBase}/entries/${e(id)}/block-locks`),
        /**
         * Replaces the whole list (a lock left out is unlocked). 422 for keys the entry doesn't
         * hold as a run or an overlap; 409 when `expectedVersion` is stale.
         */
        set: (
          id: string,
          locks: readonly BlockLockInput[],
          opts: { readonly expectedVersion?: number } = {},
        ) => put<EntryBlockLocksSet>(`${envBase}/entries/${e(id)}/block-locks`, { locks, ...opts }),
      },
      /**
       * Saves a new draft version with these field values. With `expectedVersion` (the
       * `currentVersion` you read), a save made since is a 409 and nothing is saved.
       */
      update: (id: string, fields: EntryFields, opts: { readonly expectedVersion?: number } = {}) =>
        put<EntryView>(`${envBase}/entries/${e(id)}`, { fields, ...opts }),
      /**
       * Changes one locale of the entry's SEO metadata and saves a new draft version (publish to put
       * it live). 422 when its content type has no Seo field.
       */
      setSeo: (id: string, change: EntrySeoChange) =>
        patch<EntryView>(`${envBase}/entries/${e(id)}/seo`, change),
      /**
       * Edits blocks by `_key` (insert, update, move, remove, duplicate) and saves a new draft
       * version. All ops apply or none do (a 422 naming the op that failed); a 409 when the entry
       * is no longer at `expectedVersion`. Undo with `result.inverse` at the new version.
       */
      patchBlocks: (id: string, change: { expectedVersion: number; ops: readonly BlockOp[] }) =>
        patch<BlockPatchResult>(`${envBase}/entries/${e(id)}/blocks`, change),
      /**
       * The same patch's dry run: the checks and errors `patchBlocks` would give, then the fields
       * as the save would store them and the patch as it would apply. Nothing is written.
       */
      checkBlocks: (id: string, change: { expectedVersion: number; ops: readonly BlockOp[] }) =>
        post<BlockPatchCheck>(`${envBase}/entries/blocks/validate`, { entryId: id, ...change }),
      /**
       * Composes blocks for one place with AI, from the blocks the block rules allow there, with
       * images found in the asset library. Answers the insert ops (send them with `patchBlocks`
       * at `expectedVersion`), judged as `checkBlocks` judges them; nothing is saved. A 422 for a
       * locked or full place, or an answer that breaks a rule in the field.
       */
      generateBlocks: (request: GenerateBlocksRequest) =>
        post<GeneratedBlocks>(`${envBase}/entries/blocks/generate`, request),
      /** The entry's blocks fields as a tree of keys, types and labels, to build a patch from. */
      outlineBlocks: (id: string, opts: { field?: string; locale?: string } = {}) =>
        get<BlocksOutline>(`${envBase}/entries/${e(id)}/blocks`, {
          field: opts.field,
          locale: opts.locale,
        }),
      /**
       * Moves an entry in its content type's manual order (`order=sys.position`): right after
       * another entry (`{ after: id }`, `null` for first) or right before one (`{ before: id }`,
       * `null` for last). Live: no new version, no publish.
       */
      move: (id: string, place: { after: string | null } | { before: string | null }) =>
        post<{ id: string; contentTypeApiId: string; position: string }>(
          `${envBase}/entries/${e(id)}/move`,
          place,
        ),
      /**
       * Mints an expiring preview link (default 72 hours). `frontendUrl` is the entry on your
       * site when its type has a preview template, filled in `locale` (the space's default).
       */
      previewLink: (
        id: string,
        opts: {
          readonly ttlHours?: number;
          readonly previewBaseUrl?: string;
          readonly locale?: string;
        } = {},
      ) => post<PreviewLink>(`${envBase}/entries/${e(id)}/preview-link`, opts),
      /**
       * Publishes the current draft. With `expectedVersion` (the `currentVersion` you read), a
       * draft saved since makes it a 409 that changes nothing.
       */
      publish: (id: string, opts?: Held) =>
        post<Entry>(`${envBase}/entries/${e(id)}/published${held(opts)}`),
      /** Withdraws it from Delivery; `expectedVersion` holds it as for `publish`. */
      unpublish: (id: string, opts?: Held) =>
        del<Entry>(`${envBase}/entries/${e(id)}/published${held(opts)}`),
      /** Entries/assets that link to this entry ("what links here"). */
      reverseReferences: (id: string) =>
        items(get<{ items: unknown[] }>(`${envBase}/entries/${e(id)}/reverse-references`)),
      bulkCreate: (batch: readonly { contentTypeApiId: string; fields: EntryFields }[]) =>
        post<BulkSummary>(`${envBase}/bulk/entries`, { items: batch }),
      bulkPublish: (ids: readonly string[]) =>
        post<BulkSummary>(`${envBase}/bulk/entries/publish`, { ids }),
      bulkUnpublish: (ids: readonly string[]) =>
        post<BulkSummary>(`${envBase}/bulk/entries/unpublish`, { ids }),
      versions: {
        list: (id: string) =>
          items(get<{ items: EntryVersion[] }>(`${envBase}/entries/${e(id)}/versions`)),
        get: (id: string, version: number) =>
          get<EntryVersion>(`${envBase}/entries/${e(id)}/versions/${version}`),
        /**
         * A readable diff between two versions, per field and locale with detail by field type.
         * Either side is a version number, `'draft'` or `'published'`.
         */
        diff: (id: string, from: VersionRef, to: VersionRef) =>
          get<unknown>(`${envBase}/entries/${e(id)}/versions/diff`, { from, to }),
        /**
         * A short narrative of that diff in plain text (`field-assist` AI; 409
         * `ai_capability_disabled` when the space turned it off, 429 over the AI budget, 503
         * when the model fails). A repeated request is answered from a cache; `fresh` asks again
         * (with `content:write`; otherwise the cached one comes back).
         */
        summarize: (
          id: string,
          from: VersionRef,
          to: VersionRef,
          opts: { readonly fresh?: boolean } = {},
        ) =>
          request<ChangeSummary>(
            'POST',
            `${envBase}/entries/${e(id)}/versions/diff/summary`,
            undefined,
            { from, to, fresh: opts.fresh ? 'true' : undefined },
          ),
        /**
         * Copies an old version's fields into a NEW draft version; `expectedVersion` (the draft
         * you read) makes a draft saved since a 409.
         */
        restore: (id: string, version: number, opts?: Held) =>
          post<EntryView>(`${envBase}/entries/${e(id)}/versions/${version}/restore${held(opts)}`),
      },
    },

    assets: {
      /** One page of the library; pass `nextCursor` back as `cursor` for the next. */
      list: (query: AssetListQuery = {}) =>
        get<AssetPage>(`${envBase}/assets`, assetListParams(query)),
      /**
       * Every asset the query matches, following `nextCursor` a page (`limit`) at a time as the
       * loop asks for more: `for await (const asset of cma.assets.iterate({ kind: 'image' })) …`.
       */
      iterate: (query: AssetListQuery = {}): AsyncGenerator<Asset, void, undefined> =>
        pages(query.cursor, (cursor) =>
          get<AssetPage>(`${envBase}/assets`, { ...assetListParams(query), cursor }),
        ),
      get: (id: string) => get<Asset>(`${envBase}/assets/${e(id)}`),
      documentTemplate: () => get<DocumentTemplate>(`${envBase}/document-ingestion/template`),
      setDocumentTemplate: (template: DocumentTemplate) =>
        put<DocumentTemplate>(`${envBase}/document-ingestion/template`, template),
      documentPage: (id: string, page: number, mediaOffset?: number) =>
        get<DocumentPage>(`${envBase}/assets/${e(id)}/document/pages/${page}`, { mediaOffset }),
      /** Hybrid search of the library (full text and semantic), with facet counts. */
      search: (query: AssetSearchQuery) =>
        get<AssetSearchPage>(`${envBase}/assets/search`, { ...query }),
      /** Runs ingest on the asset's current file again (a retry after `ingestStatus: error`). */
      reingest: (id: string) => post<Asset>(`${envBase}/assets/${e(id)}/reingest`),
      /**
       * Sends assets through ingest as a bulk job: those never ingested or whose ingest failed,
       * or every asset with a file (`all`). While one is running, that job comes back
       * (`running: true`). Follow `job` with `bulkJobs.get`.
       */
      reindex: (opts: { all?: boolean } = {}) =>
        post<{ assets: number; job?: { id: string; status: string }; running?: true }>(
          `${envBase}/assets/reindex`,
          opts,
        ),
      /**
       * Creates a draft asset and returns a presigned upload target. PUT the
       * bytes to `upload.url` with `upload.headers`, then publish the asset.
       */
      create: (input: CreateAssetInput) => post<CreatedAsset>(`${envBase}/assets`, input),
      /**
       * Creates a draft asset from a file at a public URL, which the server downloads (no
       * redirects, size-capped); ingest then runs as for an upload. When an asset here already
       * holds exactly these bytes, that one comes back with `deduplicated: true` instead.
       */
      createFromUrl: (input: CreateAssetFromUrlInput) =>
        post<AssetFromUrl>(`${envBase}/assets/from-url`, input),
      /** Changes only the keys sent; publish again to carry them into Delivery. */
      setMetadata: (id: string, metadata: AssetMetadataPatch) =>
        patch<Asset>(`${envBase}/assets/${e(id)}/metadata`, metadata),
      /** The entry fields that link to this asset. */
      usage: (id: string) => items(get<{ items: AssetLink[] }>(`${envBase}/assets/${e(id)}/usage`)),
      /**
       * A URL for the image resized or re-encoded, built from its stored file URL; `fit: 'crop'`
       * is anchored to its focal point. Images only (others are a 422). For a published image,
       * prefer the delivered asset's `srcset` and `renditions`.
       */
      transformUrl: (id: string, transform: ImageTransform) =>
        get<TransformedImage>(`${envBase}/assets/${e(id)}/transform`, {
          w: transform.width,
          h: transform.height,
          fit: transform.fit,
          fm: transform.format,
          q: transform.quality,
        }),
      /**
       * Suggests alt text for an image from its file name, title, description and `context` (not
       * the pixels); `apply` saves it too. Counted against the space's AI budget.
       */
      generateAltText: (id: string, input: GenerateAltTextInput = {}) =>
        post<AltTextResult>(`${envBase}/assets/${e(id)}/alt-text`, input),
      /**
       * Picks tags for an image from the space's tags and suggests new names; `apply` creates the
       * new tags and sets them all on the asset.
       */
      autoTag: (id: string, input: AutoTagInput = {}) =>
        post<AutoTagResult>(`${envBase}/assets/${e(id)}/auto-tag`, input),
      /** A 409 (`isAssetRightsError`) under embargo or past its expiry. */
      publish: (id: string) => post<Asset>(`${envBase}/assets/${e(id)}/published`),
      unpublish: (id: string) => del<Asset>(`${envBase}/assets/${e(id)}/published`),
      /** Takes it out of Delivery and out of the default listing; `restore` brings it back. */
      archive: (id: string) => post<Asset>(`${envBase}/assets/${e(id)}/archive`),
      restore: (id: string) => post<Asset>(`${envBase}/assets/${e(id)}/restore`),
      /**
       * Deletes it for good. A 409 while entries link to it (`isAssetInUse`): `error.usage`
       * lists the first 50 links (each with the entry's `contentTypeApiId` and `entryTitle`) and
       * `error.total` counts them all.
       */
      delete: (id: string) => del<void>(`${envBase}/assets/${e(id)}`),
      /** Files assets in a folder (`null`: the root), up to 500 at once. */
      move: (ids: readonly string[], folderId: string | null) =>
        post<{ moved: number }>(`${envBase}/assets/move`, { ids, folderId }),
      /**
       * Moves, tags, publishes, unpublishes or archives many assets as a resumable bulk job.
       * Follow it with `bulkJobs.get`; `bulkJobs.report` names each asset that failed.
       */
      bulk: (input: AssetBulkInput) => post<BulkJob>(`${envBase}/assets/bulk`, input),
      /**
       * Replaces the asset's file with `body`, whatever its size: one signed PUT and the commit
       * up to 100 MiB, a multipart upload above it whose completion commits (parts retried on
       * their own, progress after each, as `upload`). Returns the asset at its new version. A
       * published asset keeps its published file until republished; a replace or restore that
       * committed first is a 409 `ManagementError`.
       */
      replaceFile: (
        id: string,
        input: { fileName: string; contentType: string; body: UploadBody },
        uploadOpts: UploadOptions = {},
      ): Promise<Asset> => {
        const { body, ...rest } = input;
        return transfer(body, uploadOpts, {
          single: async () => {
            const r = await post<AssetFileReplacement>(`${envBase}/assets/${e(id)}/file`, rest);
            return {
              ...r.upload,
              done: () => post<Asset>(`${envBase}/assets/${e(id)}/file/commit`, r.commit),
            };
          },
          parts: async (size) => {
            const r = await post<MultipartReplacementStarted>(
              `${envBase}/assets/${e(id)}/file/uploads`,
              { ...rest, size },
            );
            return { assetId: id, ...r.upload };
          },
        });
      },
      /**
       * The single-PUT replace, one step at a time (`replaceFile` runs it for you): PUT the bytes
       * to `upload.url` with `upload.headers`, then `commitFile(id, commit)`. The URL stores once:
       * a second PUT through it is 412.
       */
      startReplace: (id: string, input: { fileName: string; contentType: string }) =>
        post<AssetFileReplacement>(`${envBase}/assets/${e(id)}/file`, input),
      /** Makes an uploaded replacement current as a new version. */
      commitFile: (id: string, commit: AssetFileReplacement['commit']) =>
        post<Asset>(`${envBase}/assets/${e(id)}/file/commit`, commit),
      /** Every file the asset has had, newest first. */
      versions: (id: string) =>
        items(get<{ items: AssetVersion[] }>(`${envBase}/assets/${e(id)}/versions`)),
      /** Makes an earlier version's file current again, as a new version. */
      restoreVersion: (id: string, version: number) =>
        post<Asset>(`${envBase}/assets/${e(id)}/versions/${version}/restore`),
      /**
       * Replaces the asset's usage rights (`{}` clears them). On a published asset they apply at
       * once; needs content:publish.
       */
      setRights: (id: string, rights: AssetRights) =>
        put<Asset>(`${envBase}/assets/${e(id)}/rights`, rights),
      /**
       * Uploads a file as a new draft asset, whatever its size: one signed PUT up to 100 MiB, a
       * multipart upload above it (parts retried on their own, `concurrency` at once, progress
       * after each). A failed or aborted multipart upload is aborted on the server too. Returns
       * the asset once its bytes are stored. The signed PUT stores once: a retry answered 412
       * means an earlier attempt's bytes landed (its answer was lost), so it counts as stored; a
       * 412 on the first attempt is thrown as a `ManagementError` with status 412.
       */
      upload: (input: UploadAssetInput, uploadOpts: UploadOptions = {}): Promise<Asset> => {
        const { body, ...rest } = input;
        return transfer(body, uploadOpts, {
          single: async () => {
            const created = await post<CreatedAsset>(`${envBase}/assets`, rest);
            return { ...created.upload, done: async () => created.asset };
          },
          parts: async (size) => {
            const started = await post<MultipartUploadStarted>(`${envBase}/assets/uploads`, {
              ...rest,
              size,
            });
            return { assetId: started.asset.id, ...started.upload };
          },
        });
      },
      /** The multipart steps one at a time (`upload` runs them for you). */
      uploads: {
        start: (input: CreateAssetInput & { size: number }) =>
          post<MultipartUploadStarted>(`${envBase}/assets/uploads`, input),
        /** Starts replacing an asset's file in parts; completing the upload commits it. */
        startReplace: (
          id: string,
          input: { fileName: string; contentType: string; size: number },
        ) => post<MultipartReplacementStarted>(`${envBase}/assets/${e(id)}/file/uploads`, input),
        signParts: (assetId: string, uploadId: string, partNumbers: readonly number[]) =>
          post<{ parts: SignedPart[] }>(
            `${envBase}/assets/${e(assetId)}/uploads/${e(uploadId)}/parts`,
            { partNumbers },
          ),
        complete: (
          assetId: string,
          uploadId: string,
          parts: readonly { partNumber: number; etag: string }[],
        ) =>
          post<Asset>(`${envBase}/assets/${e(assetId)}/uploads/${e(uploadId)}/complete`, {
            parts,
          }),
        abort: (assetId: string, uploadId: string) =>
          del<void>(`${envBase}/assets/${e(assetId)}/uploads/${e(uploadId)}`),
      },
      collections: {
        /** By name; pass `nextCursor` back as `cursor` for the next page. */
        list: (o: { limit?: number; cursor?: string } = {}) =>
          get<AssetCollectionPage>(`${envBase}/asset-collections`, { ...o }),
        /** Every collection, by name, a page (`limit`) at a time. */
        iterate: (
          o: { limit?: number; cursor?: string } = {},
        ): AsyncGenerator<AssetCollection, void, undefined> =>
          pages(o.cursor, (cursor) =>
            get<AssetCollectionPage>(`${envBase}/asset-collections`, { ...o, cursor }),
          ),
        get: (id: string) => get<AssetCollection>(`${envBase}/asset-collections/${e(id)}`),
        create: (input: { name: string; description?: string }) =>
          post<AssetCollection>(`${envBase}/asset-collections`, input),
        /** `description: ''` clears it. */
        update: (id: string, changes: { name?: string; description?: string }) =>
          patch<AssetCollection>(`${envBase}/asset-collections/${e(id)}`, changes),
        /** Its assets stay in the library. */
        delete: (id: string) => del<void>(`${envBase}/asset-collections/${e(id)}`),
        /** Its assets in its order, filtered as the library is. */
        assets: (id: string, query: CollectionAssetQuery = {}) =>
          get<AssetPage>(`${envBase}/asset-collections/${e(id)}/assets`, { ...query }),
        /** Every member in its order, filtered as `assets`, a page (`limit`) at a time. */
        iterateAssets: (
          id: string,
          query: CollectionAssetQuery = {},
        ): AsyncGenerator<Asset, void, undefined> =>
          pages(query.cursor, (cursor) =>
            get<AssetPage>(`${envBase}/asset-collections/${e(id)}/assets`, { ...query, cursor }),
          ),
        /** After its last member, in the order given (up to 500 ids; 1,000 members at most). */
        add: (id: string, assetIds: readonly string[]) =>
          post<{ added: number; skipped: string[] }>(
            `${envBase}/asset-collections/${e(id)}/assets`,
            { assetIds },
          ),
        remove: (id: string, assetIds: readonly string[]) =>
          post<{ removed: number }>(`${envBase}/asset-collections/${e(id)}/assets/remove`, {
            assetIds,
          }),
        /** The named members first, in that order (up to 1,000); the rest after, as they were. */
        reorder: (id: string, assetIds: readonly string[]) =>
          put<void>(`${envBase}/asset-collections/${e(id)}/order`, { assetIds }),
      },
      /** Expiring links to a published asset or a collection (content:publish). */
      shareLinks: {
        listPage: shareLinkPage,
        async list(
          options: {
            targetType?: 'asset' | 'collection';
            targetId?: string;
            includeInactive?: boolean;
          } = {},
        ) {
          const links: ShareLink[] = [];
          for await (const link of pages(undefined, (cursor) =>
            shareLinkPage({ ...options, cursor }),
          ))
            links.push(link);
          return links;
        },
        get: (id: string) => get<ShareLink>(`${envBase}/share-links/${e(id)}`),
        create: (input: CreateShareLinkInput) => post<ShareLink>(`${envBase}/share-links`, input),
        /** It stops opening within a minute. */
        revoke: (id: string) => del<ShareLink>(`${envBase}/share-links/${e(id)}`),
      },
      /** Zip downloads of a selection or a collection, built in the background. */
      zips: {
        create: (
          input:
            | { assetIds: readonly string[]; name?: string }
            | { collectionId: string; name?: string },
        ) => post<AssetZip>(`${envBase}/asset-zips`, input),
        /** `downloadUrl` once completed. */
        get: (id: string) => get<AssetZip>(`${envBase}/asset-zips/${e(id)}`),
        list: () => items(get<{ items: AssetZip[] }>(`${envBase}/asset-zips`)),
      },
      /**
       * The space's named image presets (the same in every environment). Reading needs
       * preview:read; changing them content:manage.
       */
      renditions: {
        list: () => items(get<{ items: AssetRendition[] }>(`${envBase}/asset-renditions`)),
        get: (name: string) => get<AssetRendition>(`${envBase}/asset-renditions/${e(name)}`),
        /** A taken name is a 409; a space has at most 20. */
        create: (input: CreateAssetRenditionInput) =>
          post<AssetRendition>(`${envBase}/asset-renditions`, input),
        /** Replaces the preset (omitted keys are cleared); its URLs stay, their cache is purged. */
        update: (name: string, spec: AssetRenditionSpec) =>
          put<AssetRendition>(`${envBase}/asset-renditions/${e(name)}`, spec),
        delete: (name: string) => del<void>(`${envBase}/asset-renditions/${e(name)}`),
      },
      /** Videos hosted by the video service (a 501 when the deployment has none). */
      videos: {
        /**
         * A draft video asset and a one-time upload: POST the file as multipart form data to
         * `upload.uploadUrl`, in the field `upload.fileField`.
         */
        create: (input: CreateVideoAssetInput) =>
          post<CreatedVideoAsset>(`${envBase}/assets/videos`, input),
        /** Reads the video's processing status from the host; poll until `file.video.status` is `ready`. */
        refresh: (id: string) => post<Asset>(`${envBase}/assets/${e(id)}/video/refresh`),
      },
      folders: {
        list: () => items(get<{ items: AssetFolder[] }>(`${envBase}/asset-folders`)),
        create: (input: { name: string; parentId?: string | null }) =>
          post<AssetFolder>(`${envBase}/asset-folders`, input),
        /** Renames and/or moves it (`parentId: null`: to the root), subfolders along. */
        update: (id: string, changes: { name?: string; parentId?: string | null }) =>
          patch<AssetFolder>(`${envBase}/asset-folders/${e(id)}`, changes),
        /** Only an empty folder; one with subfolders or assets is a 409. */
        delete: (id: string) => del<void>(`${envBase}/asset-folders/${e(id)}`),
      },
    },

    /**
     * The environment's controlled vocabulary: flat tags, and concept schemes holding
     * hierarchical concepts. Lists carry each term's published usage (`usage`).
     */
    taxonomy: {
      tags: {
        list: () =>
          items(get<{ items: (Tag & { usage: TermUsage })[] }>(`${envBase}/taxonomy/tags`)),
        create: (input: { name: string } & TermFields) =>
          post<Tag>(`${envBase}/taxonomy/tags`, input),
        update: (id: string, input: { name?: string } & TermFields) =>
          patch<Tag>(`${envBase}/taxonomy/tags/${e(id)}`, input),
        delete: (id: string) => del<void>(`${envBase}/taxonomy/tags/${e(id)}`),
      },
      schemes: {
        list: () => items(get<{ items: ConceptScheme[] }>(`${envBase}/taxonomy/schemes`)),
        create: (input: { name: string }) =>
          post<ConceptScheme>(`${envBase}/taxonomy/schemes`, input),
        delete: (id: string) => del<void>(`${envBase}/taxonomy/schemes/${e(id)}`),
      },
      concepts: {
        list: (o: { scheme?: string } = {}) =>
          items(
            get<{ items: (Concept & { usage: TermUsage })[] }>(`${envBase}/taxonomy/concepts`, {
              scheme: o.scheme,
            }),
          ),
        create: (
          input: { schemeId: string; prefLabel: string; broaderId?: string | null } & TermFields,
        ) => post<Concept>(`${envBase}/taxonomy/concepts`, input),
        update: (id: string, input: { prefLabel?: string } & TermFields) =>
          patch<Concept>(`${envBase}/taxonomy/concepts/${e(id)}`, input),
        setBroader: (id: string, broaderId: string | null) =>
          put<Concept>(`${envBase}/taxonomy/concepts/${e(id)}/broader`, { broaderId }),
        delete: (id: string) => del<void>(`${envBase}/taxonomy/concepts/${e(id)}`),
      },
      /**
       * Recounts published usage from the published entries and gives a slug to any term without
       * one. The counts are kept as entries publish; this is the repair, safe to repeat.
       */
      repair: () => post<{ slugsAssigned: number }>(`${envBase}/taxonomy/repair`),
    },

    /** Durable bulk jobs (asset bulk actions, entry bulk publishing, imports), newest first. */
    bulkJobs: {
      list: (o: { limit?: number } = {}) =>
        get<BulkJob[]>(`${envBase}/bulk/jobs`, { limit: o.limit }),
      get: (id: string) => get<BulkJob>(`${envBase}/bulk/jobs/${e(id)}`),
      report: (id: string) => get<BulkJobReport>(`${envBase}/bulk/jobs/${e(id)}/report`),
      /**
       * Stops the job taking new work: chunks not yet started are skipped, one already running
       * finishes, and nothing done is rolled back. Cancelling a finished job returns it unchanged.
       */
      cancel: (id: string) => post<BulkJob>(`${envBase}/bulk/jobs/${e(id)}/cancel`),
      /**
       * Sets the same values on entries of one content type, each saved as a new draft with the
       * checks an edit makes. `fields` is field apiId → locale → value; only those change, and
       * `null` clears a locale. Entries that refuse their save are named in `report`.
       */
      setFields: (input: {
        contentTypeApiId: string;
        entryIds: readonly string[];
        fields: Record<string, Record<string, unknown>>;
      }) => post<BulkJob>(`${envBase}/bulk/jobs/set-fields`, input),
    },

    /**
     * Imports from a file (CSV, JSON, WXR) into one content type. Entries arrive as drafts;
     * `analyze` writes nothing and reports exactly what `run` or `start` would do.
     */
    imports: {
      /** The formats this deployment reads. */
      sources: () =>
        items(get<{ items: { id: string; name: string }[] }>(`${envBase}/imports/sources`)),
      analyze: (input: ImportInput) => post<ImportAnalysis>(`${envBase}/imports/analyze`, input),
      /** Runs it in the request (up to 10,000 records). */
      run: (input: ImportInput) => post<ImportResult>(`${envBase}/imports`, input),
      /** Runs it as a durable job; follow `job.id` with `bulkJobs.get` and `bulkJobs.report`. */
      start: (input: ImportInput) => post<StartedImport>(`${envBase}/imports/job`, input),
    },

    webhooks: {
      list: () => items(get<{ items: Webhook[] }>(`${envBase}/webhooks`)),
      create: (input: CreateWebhookInput) => post<Webhook>(`${envBase}/webhooks`, input),
      update: (id: string, input: UpdateWebhookInput) =>
        put<Webhook>(`${envBase}/webhooks/${e(id)}`, input),
      delete: (id: string) => del<void>(`${envBase}/webhooks/${e(id)}`),
      deliveries: (id: string, o: { limit?: number } = {}) =>
        items(
          get<{ items: WebhookDelivery[] }>(`${envBase}/webhooks/${e(id)}/deliveries`, {
            limit: o.limit,
          }),
        ),
      /** Queues a signed `webhook.test` event for this webhook alone (one attempt). */
      test: (id: string) => post<QueuedWebhookDelivery>(`${envBase}/webhooks/${e(id)}/test`),
      /** Sends a stored delivery's event again, signed afresh (one attempt). */
      resend: (id: string, deliveryId: number) =>
        post<QueuedWebhookDelivery>(`${envBase}/webhooks/${e(id)}/deliveries/${deliveryId}/resend`),
    },

    releases: {
      list: () => items(get<{ items: ReleaseSummary[] }>(`${envBase}/releases`)),
      get: (id: string) => get<ReleaseWithItems>(`${envBase}/releases/${e(id)}`),
      create: (input: { title: string; description?: string }) =>
        post<Release>(`${envBase}/releases`, input),
      delete: (id: string) => del<void>(`${envBase}/releases/${e(id)}`),
      addEntry: (id: string, input: { entityId: string; action?: ScheduledActionType }) =>
        post<ReleaseWithItems>(`${envBase}/releases/${e(id)}/items`, input),
      removeEntry: (id: string, entityId: string) =>
        del<ReleaseWithItems>(`${envBase}/releases/${e(id)}/items/${e(entityId)}`),
      /** Ships the bundle: publishes/unpublishes every member atomically. */
      publish: (id: string) => post<ReleaseWithItems>(`${envBase}/releases/${e(id)}/published`),
    },

    scheduledActions: {
      list: (o: { status?: ScheduledActionStatus } = {}) =>
        items(
          get<{ items: ScheduledAction[] }>(`${envBase}/scheduled-actions`, { status: o.status }),
        ),
      create: (input: {
        action: ScheduledActionType;
        entityType: ScheduledEntityType;
        entityId: string;
        scheduledFor: string;
      }) => post<ScheduledAction>(`${envBase}/scheduled-actions`, input),
      cancel: (id: string) => del<ScheduledAction>(`${envBase}/scheduled-actions/${e(id)}`),
    },

    /** Deployment-wide: not bound to the client's space. */
    spaces: {
      /** The spaces this token can reach (all of them for a deployment admin, else its own). */
      list: () => items(get<{ items: SpaceRef[] }>(`${root}/spaces`)),
      /** Creates a space, optionally with a starter. Deployment administrators only. */
      create: (input: CreateSpaceInput) => post<CreatedSpace>(`${root}/spaces`, input),
      /** The starters `create` accepts on this deployment. Deployment administrators only. */
      starters: () => items(get<{ items: SpaceStarterInfo[] }>(`${root}/starters`)),
      /** A background starter install's progress (`create`'s `installing.install`). */
      starterInstall: (spaceId: string, environmentId: string, install: string) =>
        get<StarterInstall>(
          `${root}/spaces/${encodeURIComponent(spaceId)}/environments/${encodeURIComponent(environmentId)}/starter-installs/${encodeURIComponent(install)}`,
        ),
    },

    /** The space's locales and what is set per locale (the client's space and environment). */
    locales: {
      /** The space config, every locale's settings resolved (delivered, direction). */
      get: () => get<SpaceLocales>(`${envBase}/space-config`),
      /**
       * Changes the named locales' settings; the others keep theirs. `delivered: false` takes a
       * locale out of Delivery (404 when asked for, skipped by fallbacks and the sitemap) while
       * editors keep writing it. Needs `space:admin`.
       */
      set: (localeSettings: Readonly<Record<string, LocaleSettings>>) =>
        put<SpaceLocales>(`${envBase}/locale-settings`, { localeSettings }),
    },

    environments: {
      list: () => items(get<{ items: unknown[] }>(`${spaceBase}/environments`)),
      create: (id: string, name?: string) =>
        post<{ id: string }>(`${spaceBase}/environments`, { id, name }),
      aliases: {
        list: () => items(get<{ items: unknown[] }>(`${spaceBase}/environment-aliases`)),
        /** Creates or repoints an alias (atomic cutover). */
        set: (alias: string, targetEnvironmentId: string) =>
          put<unknown>(`${spaceBase}/environment-aliases/${e(alias)}`, { targetEnvironmentId }),
        delete: (alias: string) => del<void>(`${spaceBase}/environment-aliases/${e(alias)}`),
      },
    },

    frontend: {
      /**
       * Connects a frontend: mints a delivery key (and, with `preview`, a preview key) and answers
       * what its config needs. The tokens are in this answer only. Needs space:admin.
       */
      connect: (input: ConnectFrontendInput = {}) =>
        post<FrontendConnection>(`${envBase}/frontend-connections`, input),
    },

    /** The space's roles (space:admin). Keys and people holding one pick up a change live. */
    roles: {
      list: () => items(get<{ items: Role[] }>(`${spaceBase}/roles`)),
      get: (id: string) => get<Role>(`${spaceBase}/roles/${e(id)}`),
      /** 422 for an unknown scope or action. */
      create: (input: RoleInput) => post<Role>(`${spaceBase}/roles`, input),
      /**
       * Replaces the whole role as its next version. With `expectedVersion`, a save made since is
       * a 409 (`isConflict`; `error.details.version` is the version in force); 409 `last_admin`
       * when it would leave the space with no administrator.
       */
      update: (id: string, input: RoleUpdateInput) =>
        put<Role>(`${spaceBase}/roles/${e(id)}`, input),
      /** Refused for a built-in role, and while an active key or a person holds it. */
      delete: (id: string) => del<void>(`${spaceBase}/roles/${e(id)}`),
    },

    apiKeys: {
      list: () => items(get<{ items: ApiKeySummary[] }>(`${spaceBase}/api-keys`)),
      create: (input: CreateApiKeyInput) => post<CreatedApiKey>(`${spaceBase}/api-keys`, input),
      revoke: (id: string) => del<void>(`${spaceBase}/api-keys/${e(id)}`),
    },
  };
}

export type ManagementClient = ReturnType<typeof createManagementClient>;
