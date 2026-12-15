import type {
  AccessPolicy,
  AgentRunner,
  AppContext,
  AssetSearchDeps,
  RagDeps,
  WorkflowNodeDeps,
} from '@contentworker/application';
import type { AgentReview } from '@contentworker/domain';
import type {
  AIProvider,
  AssetIngestQueue,
  BlobStore,
  Hasher,
  ImportScriptSandbox,
  ImportSource,
  MigrationRunner,
  RemoteFetcher,
  SiteSource,
  SpaceExportReader,
  WorkflowEngine,
} from '@contentworker/ports';

/**
 * Everything the MCP tool server needs. Built per request by the composition
 * root (`main.ts`) from the same wiring the HTTP API uses, so MCP tools are
 * just another caller of the application use-cases.
 */
export interface McpDeps {
  readonly ctx: AppContext;
  /** Current session bookmark, sampled after a tool's writes and audit row commit. */
  readonly bookmark?: () => string | undefined;
  readonly ai: AIProvider;
  readonly rag: RagDeps;
  /** Asset search's indexes (as AuthDeps' `assetSearch`); absent, the RAG wiring's. */
  readonly assetSearch?: AssetSearchDeps;
  /** Delivers review decisions to a durable HITL watcher (optional). */
  readonly signalReview?: (
    review: AgentReview,
    decision: 'approved' | 'rejected',
  ) => Promise<boolean>;
  /** Agent-workflow runtime for on-demand agent actions (moderation). */
  readonly agents: AgentRunner;
  readonly hasher: Hasher;
  /** Root token granting all scopes across all spaces. */
  readonly adminToken: string;
  /** When true, publish runs moderation first and blocks flagged content. */
  readonly moderateBeforePublish?: boolean;
  /** Readers for external content formats, by source id. */
  readonly importSources?: Readonly<Record<string, ImportSource>>;
  /** Reads the JSON space export format. Absent: the space export tools refuse. */
  readonly spaceExportReader?: SpaceExportReader;
  /** Starts/signals/cancels editorial workflow runs; absent → run tools refuse (not configured). */
  readonly workflowEngine?: WorkflowEngine;
  /** AI, email and webhook ports for workflow node compensations (cancel). */
  readonly workflowNodes?: WorkflowNodeDeps;
  /** Object storage, where environment import and clone jobs stage their work. Absent: those
   *  tools run synchronously (local fakes, tests). */
  readonly blob?: BlobStore;
  /** Hands asset files to ingest; absent, asset_reingest refuses (not configured). */
  readonly assetIngest?: AssetIngestQueue;
  /** Bounded, redirect-refusing outbound GETs (embed metadata); absent, embed_resolve refuses. */
  readonly remoteFetcher?: RemoteFetcher;
  /** Reads a site for a migration (as AuthDeps'); absent, the steps that fetch refuse. */
  readonly siteSource?: SiteSource;
  /** Runs migration import scripts (as AuthDeps'); absent, the try and transform tools refuse. */
  readonly importScriptSandbox?: ImportScriptSandbox;
  /** Starts and signals migration drivers (as AuthDeps'); absent, start and publish refuse. */
  readonly migrationRunner?: MigrationRunner;
  /** Whether people sign in through SSO (for the last-administrator rule). Absent: no SSO. */
  readonly accessPolicy?: AccessPolicy;
  /** The admin's origin, where invitation links open (as AuthDeps' `inviteOrigin`). */
  readonly inviteOrigin?: string;
  /** Whether space_create offers the demo starters (as AuthDeps' `demoStarters`). */
  readonly demoStarters?: boolean;
}
