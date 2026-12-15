import { join } from 'node:path';
import type { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLoaderHost } from '../fixtures/loader-host';

let host: Miniflare;
beforeAll(async () => {
  host = await startLoaderHost(join(import.meta.dirname, 'fixtures', 'host.ts'));
}, 60_000);
afterAll(async () => {
  await host?.dispose();
});

it.each([
  { title: '  News  ', expected: { payload: { title: 'News' } } },
  { title: '  ', expected: { veto: { hook: 'com.example.title', reason: 'A title is required' } } },
])('invokes the installed before-save hook for title "$title"', async ({ title, expected }) => {
  const response = await host.dispatchFetch('http://host/', {
    method: 'POST',
    body: JSON.stringify({ title }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(expected);
});
