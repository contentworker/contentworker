import {
  type AppContext,
  createContentType,
  createEntry,
  createSpace,
  defineWorkflow,
  deleteWorkflow,
  getEntryWorkflowState,
  getWorkflowVersion,
  publishContentType,
  SYSTEM_CALLER,
  transitionEntry,
} from '@contentworker/application';
import { SCOPES } from '@contentworker/domain';
import { expect, it } from 'vitest';
import { createD1Store } from '../src/store';
import { testDb } from './env';

it('stores workflow steps in scope and keeps pinned versions readable after deletion', async () => {
  const store = createD1Store(testDb);
  const ctx: AppContext = {
    store,
    clock: { now: () => new Date('2026-01-01T00:00:00Z') },
    ids: { newId: () => crypto.randomUUID() },
  };
  const spaceId = `steps-${crypto.randomUUID()}`;
  const scope = { spaceId, environmentId: 'main' };
  await createSpace(ctx, { spaceId, name: 'Steps', defaultLocale: 'en-US' });
  await createContentType(ctx, SYSTEM_CALLER, scope, {
    apiId: 'post',
    name: 'Post',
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
  await publishContentType(ctx, scope, 'post');
  const { entry } = await createEntry(ctx, scope, {
    contentTypeApiId: 'post',
    fields: { title: { 'en-US': 'Draft' } },
  });
  const workflow = await defineWorkflow(ctx, scope, {
    name: 'Review',
    steps: [{ id: 'review', name: 'Review', requiredScope: SCOPES.contentWrite }],
  });
  const input = { entryId: entry.id, workflowId: workflow.id, toStepId: 'review' };
  await transitionEntry(ctx, scope, input, [SCOPES.contentWrite]);
  const state = { entryId: entry.id, workflowId: workflow.id, currentStepId: 'review' };
  expect(await getEntryWorkflowState(ctx, scope, entry.id)).toEqual(state);
  expect(
    await getEntryWorkflowState(ctx, { spaceId, environmentId: 'other' }, entry.id),
  ).toBeNull();
  await deleteWorkflow(ctx, scope, workflow.id);
  expect(await getEntryWorkflowState(ctx, scope, entry.id)).toBeNull();
  expect(await store.workflows.getState(scope, entry.id)).toEqual(state);
  expect(await getWorkflowVersion(ctx, scope, workflow.id, 1)).toMatchObject({
    name: 'Review',
    version: 1,
  });
});
