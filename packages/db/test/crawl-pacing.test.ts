import { expect, it } from 'vitest';
import { createCrawlPacer } from '../src/crawl-pacer';
import { testDb } from './env';

it('shares robots policy and spaces page fetches from completion across independent workers', async () => {
  const a = createCrawlPacer(testDb);
  const b = createCrawlPacer(testDb);
  const host = 'https://pacing.test';
  const page = { id: 'a', timeoutMs: 10000, robots: false, delayMs: 0 };
  expect(await a.acquire(host, 100, { ...page, robots: true })).toEqual({ leased: true });
  expect(await b.acquire(host, 100, { ...page, id: 'b' })).toHaveProperty('waitMs');
  await a.finish(host, 'a', 300, 1500);
  expect(await b.acquire(host, 500, page)).toEqual({ waitMs: 1300 });
  const starts = await Promise.all([
    a.acquire(host, 1800, page),
    b.acquire(host, 1800, { ...page, id: 'b' }),
  ]);
  expect(starts.filter((r) => 'leased' in r)).toEqual([{ leased: true }]);
  const winner = 'leased' in starts[0]! ? 'a' : 'b';
  await a.finish(host, winner, 4500);
  expect(await b.acquire(host, 5900, page)).toEqual({ waitMs: 100 });
  expect(await b.acquire(host, 6000, page)).toEqual({ leased: true });
});

it('recovers an abandoned lease and ignores a late release by its original owner', async () => {
  const pacer = createCrawlPacer(testDb);
  const host = 'https://recovery.test';
  const probe = { id: 'old', timeoutMs: 1000, robots: true, delayMs: 0 };
  expect(await pacer.acquire(host, 0, probe)).toEqual({ leased: true });
  expect(await pacer.acquire(host, 1000, { ...probe, id: 'new' })).toEqual({ leased: true });
  await pacer.finish(host, 'old', 1100, 0);
  expect(await pacer.acquire(host, 1200, probe)).toHaveProperty('waitMs');
  await pacer.finish(host, 'new', 1300, 0);
  expect(await pacer.acquire(host, 1300, { ...probe, robots: false })).toEqual({ leased: false });
});
