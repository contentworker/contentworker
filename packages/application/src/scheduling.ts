import {
  authorizeContent,
  cancelAction,
  completeAction,
  DomainError,
  failAction,
  InvalidStateError,
  NotFoundError,
  type Principal,
  type ScheduledAction,
  type ScheduledActionType,
  type ScheduledEntityType,
  type Scope,
  SYSTEM_ACTOR,
} from '@contentworker/domain';
import { type ContentStoreTx, TransactionConflictError } from '@contentworker/ports';
import { type AppContext, withActor } from './context';
import { assertReleaseUngated, loadPublishGuard } from './publish-gate';
import { publishEntryTx, unpublishEntryTx } from './publishing';
import { authorizeReleaseMembers, publishReleaseTx } from './releases';

export interface ScheduleActionInput {
  readonly action: ScheduledActionType;
  readonly entityType: ScheduledEntityType;
  readonly entityId: string;
  /** ISO-8601 instant the action becomes due. */
  readonly scheduledFor: string;
}

/**
 * Schedules an entry publish/unpublish or a release publish for a future instant.
 *
 * A publish of something a gated workflow covers is refused now (`PublishGatedError`), and again
 * when it fires, since gating can be turned on in between: a scheduled publish never runs from a
 * workflow run, so it can never pass a gate (not even one a workflow's `content.schedule` node
 * created).
 *
 * The action fires later with no one behind it, so the `principal` scheduling it is authorized now:
 * its role must grant the action (`publish` or `unpublish`) on the entry's type, or on every
 * release member's.
 */
export async function scheduleAction(
  ctx: AppContext,
  scope: Scope,
  input: ScheduleActionInput,
  opts: { readonly principal?: Principal } = {},
): Promise<ScheduledAction> {
  // Validate the target exists now (it may still be deleted before firing — the
  // worker handles that by failing the action rather than crashing).
  if (input.entityType === 'Entry') {
    const found = await ctx.store.entries.get(scope, input.entityId);
    if (!found) throw new NotFoundError('Entry', input.entityId);
    if (opts.principal)
      authorizeContent(opts.principal, input.action, found.entry.contentTypeApiId);
    if (input.action === 'publish') {
      const guard = await loadPublishGuard(ctx.store.workflowGraphs, scope);
      guard.assert(input.entityId, found.entry.contentTypeApiId);
    }
  } else {
    if (input.action === 'unpublish')
      throw new InvalidStateError('Unpublishing a release is not supported');
    if (!(await ctx.store.releases.get(scope, input.entityId))) {
      throw new NotFoundError('Release', input.entityId);
    }
    const guard = await loadPublishGuard(ctx.store.workflowGraphs, scope);
    const items = await ctx.store.releases.listItems(scope, input.entityId);
    await authorizeReleaseMembers(ctx.store, scope, items, opts.principal);
    await assertReleaseUngated(ctx.store, scope, input.entityId, items, guard);
  }

  const action: ScheduledAction = {
    id: ctx.ids.newId(),
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    scheduledFor: input.scheduledFor,
    status: 'pending',
    createdAt: ctx.clock.now().toISOString(),
  };
  await ctx.store.scheduledActions.create(scope, action);
  return action;
}

export async function listScheduledActions(
  ctx: AppContext,
  scope: Scope,
  query: { status?: string } = {},
): Promise<ScheduledAction[]> {
  return ctx.store.scheduledActions.list(scope, query);
}

/** Cancels a pending scheduled action so it never fires. */
export async function cancelScheduledAction(
  ctx: AppContext,
  scope: Scope,
  id: string,
): Promise<ScheduledAction> {
  const action = await ctx.store.scheduledActions.get(scope, id);
  if (!action) throw new NotFoundError('ScheduledAction', id);
  const canceled = cancelAction(action);
  try {
    await ctx.store.scheduledActions.finishPending(scope, canceled);
  } catch (err) {
    if (err instanceof TransactionConflictError)
      throw new InvalidStateError('Action is no longer pending');
    throw err;
  }
  return canceled;
}

/** Executes one action's effect through the normal use-cases. */
async function execute(
  ctx: AppContext,
  tx: ContentStoreTx,
  scope: Scope,
  action: ScheduledAction,
): Promise<void> {
  if (action.entityType === 'Entry') {
    if (action.action === 'publish') await publishEntryTx(ctx, tx, scope, action.entityId);
    else await unpublishEntryTx(ctx, tx, scope, action.entityId);
    return;
  }
  // Release
  if (action.action === 'publish') {
    await publishReleaseTx(ctx, tx, scope, action.entityId);
    return;
  }
  throw new InvalidStateError('Unpublishing a release is not supported');
}

export interface RunDueResult {
  readonly executed: number;
  readonly failed: number;
}

/**
 * Runs every scheduled action whose time has arrived (across all scopes). Each
 * action is executed independently: a failure marks just that action `failed`
 * (a publish a workflow now gates fails with the `PublishGatedError` message
 * naming the workflow) and the loop continues. Called on a timer by the worker. Idempotent by status
 * — a completed/canceled action is never re-run.
 */
export async function runDueScheduledActions(
  ctx: AppContext,
  opts: { limit?: number } = {},
): Promise<RunDueResult> {
  const now = ctx.clock.now().toISOString();
  const due = await ctx.store.scheduledActions.findDue(now, opts.limit);
  let executed = 0;
  let failed = 0;
  const interruptions: unknown[] = [];
  // Nobody is at the keyboard when a schedule fires: the publish is written as the system.
  const acting = withActor(ctx, SYSTEM_ACTOR);
  for (const { scope, action } of due) {
    try {
      // Claim and apply the effect in one batch. An interrupted batch leaves the action due.
      await ctx.store.withTransaction(async (tx) => {
        await tx.scheduledActions.finishPending(scope, completeAction(action, now));
        await execute(acting, tx, scope, action);
      });
      executed += 1;
    } catch (err) {
      if (err instanceof TransactionConflictError) continue;
      if (!(err instanceof DomainError)) {
        interruptions.push(err);
        continue;
      }
      try {
        await ctx.store.scheduledActions.finishPending(scope, failAction(action, now, err.message));
        failed += 1;
      } catch (race) {
        if (!(race instanceof TransactionConflictError)) interruptions.push(race);
      }
    }
  }
  // Surface infrastructure failures to cron after giving independent actions their turn.
  if (interruptions.length) throw interruptions[0];
  return { executed, failed };
}
