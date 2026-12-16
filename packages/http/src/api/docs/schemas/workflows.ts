import { z } from 'zod';

const workflowTrigger = z.object({
  type: z.string().describe('Trigger node type, e.g. trigger.manual or trigger.entry_published'),
  label: z.string().describe('The node catalog’s name for it, e.g. "Submit for review"'),
});

export const workflow = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  contentTypes: z.array(z.string()).describe('Content type apiIds; empty covers every type'),
  graph: z
    .object({ nodes: z.array(z.unknown()), edges: z.array(z.unknown()) })
    .describe('The DRAFT graph (what the editor shows), not necessarily what runs'),
  steps: z.array(z.unknown()).describe('Legacy steps, derived from the graph'),
  gatesPublish: z.boolean(),
  publishGated: z.boolean(),
  latestVersion: z.int().nullable().describe('Highest published version; null if never'),
  legacy: z.boolean(),
  updatedAt: z.iso.datetime().nullable(),
});

export const workflowList = z.object({
  items: z.array(
    workflow.extend({
      publishedTrigger: workflowTrigger
        .nullable()
        .describe('What starts the latest PUBLISHED version; null when never published'),
      startsAlongside: z
        .array(z.string())
        .nullable()
        .describe(
          'Ids of the other published workflows that start on the same trigger for an ' +
            'overlapping content type (each of them starts too; for trigger.manual the editor ' +
            'chooses). Null when never published',
        ),
    }),
  ),
});

export const entryState = z.object({
  entryId: z.string(),
  workflowId: z.string(),
  currentStepId: z.string(),
});
export const settings = z.object({ separateDuties: z.boolean() });
export const task = z.looseObject({
  id: z.string(),
  runId: z.string(),
  workflowId: z.string(),
  nodeId: z.string(),
  entryId: z.string(),
  contentTypeApiId: z.string(),
  kind: z.enum(['approval', 'event', 'review']),
  title: z.string(),
  status: z.string(),
  requiredScope: z.string().nullable(),
  separateDuties: z.boolean(),
  deadline: z.string(),
  requestedAt: z.string(),
  decidedAt: z.string().nullable(),
  decidedBy: z.string().nullable(),
});
