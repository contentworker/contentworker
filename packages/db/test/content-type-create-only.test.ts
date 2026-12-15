import { createContentType, createSpace, SYSTEM_CALLER } from '@contentworker/application';
import { FixedClock } from '@contentworker/test-kit';
import { expect, it } from 'vitest';
import { createD1Store } from '../src/store';
import { testDb } from './env';

it('preserves the winning definition and refuses a simultaneous create-only request', async () => {
  const store = createD1Store(testDb);
  const ctx = { store, clock: new FixedClock(), ids: { newId: () => crypto.randomUUID() } };
  const spaceId = crypto.randomUUID();
  await createSpace(ctx, { spaceId, name: 'Audit', defaultLocale: 'en-US' });
  const scope = { spaceId, environmentId: 'main' };
  const read = store.contentTypes.get.bind(store.contentTypes);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrivals = 0;
  store.contentTypes.get = async (...args) => {
    const value = await read(...args);
    if (++arrivals === 2) release();
    await gate;
    return value;
  };
  const fields = [
    {
      apiId: 'title',
      name: 'Title',
      type: 'Symbol' as const,
      localized: false,
      required: true,
      position: 0,
    },
  ];
  const saved = await Promise.allSettled(
    ['A', 'B'].map((name) =>
      createContentType(
        ctx,
        SYSTEM_CALLER,
        scope,
        { apiId: 'story', name, displayField: 'title', fields },
        { expectedVersion: 0 },
      ),
    ),
  );
  const [winner] = saved.filter((result) => result.status === 'fulfilled');
  expect(winner).toBeDefined();
  const [loser] = saved.filter((result) => result.status === 'rejected');
  expect(loser?.reason).toMatchObject({
    code: 'conflict',
    details: { version: 1, expectedVersion: 0 },
  });
  const kept = await store.contentTypes.list(scope);
  expect(kept).toHaveLength(1);
  expect(kept[0]?.name).toBe(winner?.value.name);
});
