import {
  addComment,
  commentEntryId,
  createTask,
  deleteComment,
  deleteTask,
  listComments,
  listTasks,
  reassignTask,
  reopenTask,
  resolveTask,
  taskEntryId,
  transitionEntry,
} from '@contentworker/application';
import { SCOPES } from '@contentworker/domain';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ok, scopeArgs, scopeOf, type ToolContext, toolSchema } from './shared';

export function registerCollaborationTools(server: McpServer, t: ToolContext): void {
  const { ctx, principal, guard, authorizeEntryRead } = t;
  // --- collaboration: comments, tasks, workflow --------------------------
  server.registerTool(
    'comments_list',
    {
      description: 'List comments on an entry (oldest first; threaded via parentId).',
      inputSchema: toolSchema('comments_list', () =>
        z.object({ entryId: z.string(), ...scopeArgs }),
      ),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      guard(SCOPES.previewRead, scopeOf(args));
      await authorizeEntryRead(scopeOf(args), args.entryId);
      return ok(await listComments(ctx, scopeOf(args), args.entryId));
    },
  );

  server.registerTool(
    'comments_add',
    {
      description: 'Add a comment (or threaded reply) to an entry.',
      inputSchema: toolSchema('comments_add', () =>
        z.object({
          entryId: z.string(),
          body: z.string(),
          author: z.string().optional(),
          parentId: z.string().optional(),
          ...scopeArgs,
        }),
      ),
    },
    async (args) => {
      guard(SCOPES.contentWrite, scopeOf(args));
      // Read on the entry's type, as comments_list and the REST routes ask.
      await authorizeEntryRead(scopeOf(args), args.entryId);
      return ok(
        await addComment(ctx, scopeOf(args), {
          entryId: args.entryId,
          body: args.body,
          author: args.author ?? principal.kind,
          parentId: args.parentId,
        }),
      );
    },
  );

  server.registerTool(
    'tasks_list',
    {
      description: 'List tasks on an entry.',
      inputSchema: toolSchema('tasks_list', () => z.object({ entryId: z.string(), ...scopeArgs })),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      guard(SCOPES.previewRead, scopeOf(args));
      await authorizeEntryRead(scopeOf(args), args.entryId);
      return ok(await listTasks(ctx, scopeOf(args), args.entryId));
    },
  );

  server.registerTool(
    'tasks_create',
    {
      description: 'Create an editorial task on an entry, optionally assigned to someone.',
      inputSchema: toolSchema('tasks_create', () =>
        z.object({
          entryId: z.string(),
          body: z.string(),
          assignee: z.string().optional(),
          ...scopeArgs,
        }),
      ),
    },
    async (args) => {
      guard(SCOPES.contentWrite, scopeOf(args));
      await authorizeEntryRead(scopeOf(args), args.entryId);
      return ok(
        await createTask(ctx, scopeOf(args), {
          entryId: args.entryId,
          body: args.body,
          assignee: args.assignee,
        }),
      );
    },
  );

  server.registerTool(
    'tasks_resolve',
    {
      description: 'Mark a task resolved.',
      inputSchema: toolSchema('tasks_resolve', () => z.object({ id: z.string(), ...scopeArgs })),
    },
    async (args) => {
      guard(SCOPES.contentWrite, scopeOf(args));
      await authorizeEntryRead(scopeOf(args), await taskEntryId(ctx, scopeOf(args), args.id));
      return ok(await resolveTask(ctx, scopeOf(args), args.id));
    },
  );

  server.registerTool(
    'workflow_transition',
    {
      description:
        'Move an entry into a workflow step. The target step may require a scope the ' +
        'caller must hold (enforced from the workflow definition).',
      inputSchema: toolSchema('workflow_transition', () =>
        z.object({
          entryId: z.string(),
          workflowId: z.string(),
          toStepId: z.string(),
          ...scopeArgs,
        }),
      ),
    },
    async (args) => {
      guard(SCOPES.previewRead, scopeOf(args));
      // As the route: only an entry whose type the role reads can be moved between steps.
      await authorizeEntryRead(scopeOf(args), args.entryId);
      return ok(
        await transitionEntry(
          ctx,
          scopeOf(args),
          { entryId: args.entryId, workflowId: args.workflowId, toStepId: args.toStepId },
          principal.scopes,
        ),
      );
    },
  );
  server.registerTool(
    'comments_delete',
    {
      description: 'Delete a comment.',
      inputSchema: toolSchema('comments_delete', () => z.object({ id: z.string(), ...scopeArgs })),
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.contentWrite, scope);
      await authorizeEntryRead(scope, await commentEntryId(ctx, scope, args.id));
      await deleteComment(ctx, scope, args.id);
      return ok({ deleted: args.id });
    },
  );

  server.registerTool(
    'tasks_reopen',
    {
      description: 'Reopen a task.',
      inputSchema: toolSchema('tasks_reopen', () => z.object({ id: z.string(), ...scopeArgs })),
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.contentWrite, scope);
      await authorizeEntryRead(scope, await taskEntryId(ctx, scope, args.id));
      return ok(await reopenTask(ctx, scope, args.id));
    },
  );

  server.registerTool(
    'tasks_reassign',
    {
      description: 'Reassign a task.',
      inputSchema: toolSchema('tasks_reassign', () =>
        z.object({ id: z.string(), assignee: z.string().max(256).nullable(), ...scopeArgs }),
      ),
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.contentWrite, scope);
      await authorizeEntryRead(scope, await taskEntryId(ctx, scope, args.id));
      return ok(await reassignTask(ctx, scope, args.id, args.assignee));
    },
  );

  server.registerTool(
    'tasks_delete',
    {
      description: 'Delete a task.',
      inputSchema: toolSchema('tasks_delete', () => z.object({ id: z.string(), ...scopeArgs })),
    },
    async (args) => {
      const scope = scopeOf(args);
      guard(SCOPES.contentWrite, scope);
      await authorizeEntryRead(scope, await taskEntryId(ctx, scope, args.id));
      await deleteTask(ctx, scope, args.id);
      return ok({ deleted: args.id });
    },
  );
}
