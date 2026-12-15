import { env } from 'cloudflare:workers';
import { createSiteSource } from '@contentworker/adapters/site-source';
import { createCrawlPacer } from '@contentworker/db';
import { checkMigrationSource } from '@contentworker/domain';
import { FakeRemoteFetcher } from '@contentworker/test-kit';
import { expect, it } from 'vitest';

it('honours the delay on a fresh migration request after a slow fetch completes', async () => {
  const origin = 'https://pace.test';
  const site = new FakeRemoteFetcher({
    [`${origin}/robots.txt`]: { body: 'User-agent: *\nCrawl-delay: 2' },
    [`${origin}/post`]: { contentType: 'text/html', body: '<p>Post</p>' },
  });
  let time = 0;
  const starts: number[] = [];
  const get = site.get.bind(site);
  site.get = async (...args) => {
    starts.push(time);
    time += 400;
    return get(...args);
  };
  const source = checkMigrationSource({ kind: 'crawl', url: origin });
  for (let n = 0; n < 2; n++) {
    const adapter = createSiteSource(site, {
      now: () => time,
      wait: async (ms) => {
        time += ms;
      },
      pacer: createCrawlPacer(env.DB.withSession('first-primary')),
    });
    const result = await adapter.fetchPages(source, [`${origin}/post`]);
    expect(result.pages[0]?.html).toBe('<p>Post</p>');
  }
  expect(starts).toEqual([0, 2400, 4800, 7200]);
});
