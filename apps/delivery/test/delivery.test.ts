import type { Principal } from '@contentworker/domain';
import { backoff, drain, PURGE_CALLS, PURGE_TAGS } from '@contentworker/platform/purge';
import { describe, expect, it } from 'vitest';
import { CLIENT_CACHE, clientCacheControl, hasGraphqlErrors } from '../src/client-cache';
import { canonicalUrl, fromCanonical, visibilityProfile } from '../src/profile';

const cda = (over: Partial<Principal> = {}): Principal =>
  ({ spaceId: 's1', kind: 'cda', scopes: ['delivery:read', 'search:read'], ...over }) as Principal;

describe('visibilityProfile', () => {
  it('is equal for keys that see the same content, whatever their order of scopes', async () => {
    const a = await visibilityProfile(cda());
    const b = await visibilityProfile(cda({ scopes: ['search:read', 'delivery:read'] }));
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{24}$/);
  });

  it('differs when anything that shapes a response differs', async () => {
    const base = await visibilityProfile(cda());
    expect(await visibilityProfile(cda({ spaceId: 's2' }))).not.toBe(base);
    expect(await visibilityProfile(cda({ kind: 'cpa' }))).not.toBe(base);
    expect(await visibilityProfile(cda({ scopes: ['delivery:read'] }))).not.toBe(base);
    expect(
      await visibilityProfile(
        cda({
          contentGrants: [
            { contentTypeApiId: 'post', actions: ['read'], deniedFields: ['secret'] },
          ],
        } as Partial<Principal>),
      ),
    ).not.toBe(base);
  });
});

describe('canonical URLs', () => {
  it('sorts query parameters and round-trips the public path', () => {
    const url = new URL('https://cdn.example/delivery/s1/main/entries?limit=5&content_type=post');
    const c = canonicalUrl('a'.repeat(24), url);
    expect(c).toBe(
      `https://delivery.internal/_p/${'a'.repeat(24)}/delivery/s1/main/entries?content_type=post&limit=5`,
    );
    const back = fromCanonical(new URL(c));
    expect(back?.profile).toBe('a'.repeat(24));
    expect(back?.path.pathname).toBe('/delivery/s1/main/entries');
    expect(back?.path.searchParams.get('limit')).toBe('5');
  });

  it('rejects anything that is not a canonical URL', () => {
    expect(fromCanonical(new URL('https://delivery.internal/delivery/s1/main/entries'))).toBeNull();
    expect(fromCanonical(new URL('https://delivery.internal/_p/xyz/delivery'))).toBeNull();
  });
});

type Msg = {
  body: { tags: string[]; mode?: 'purge' | 'invalidate' };
  timestamp: Date;
  attempts: number;
  acked: boolean;
  retried?: number;
  ack(): void;
  retry(o?: { delaySeconds?: number }): void;
};
const msg = (tags: string[], at = 0, mode?: 'purge' | 'invalidate'): Msg => ({
  body: mode ? { tags, mode } : { tags },
  timestamp: new Date(at),
  attempts: 1,
  acked: false,
  ack() {
    this.acked = true;
  },
  retry(o) {
    this.retried = o?.delaySeconds ?? 0;
  },
});
const batch = (messages: Msg[]) => ({ messages }) as unknown as MessageBatch<{ tags: string[] }>;

describe('purge drain', () => {
  it('leaves acknowledgements to the handoff and omits skipped cache operations', async () => {
    const source = msg(['cw:s:main']);
    const pending: unknown[] = [];
    const result = await drain(batch([source]), {
      purge: async () => ({ success: true, skipped: true }),
      settled: (m) => pending.push(m),
    });
    expect(source.acked).toBe(false);
    expect(pending).toEqual([source]);
    expect(result.purged).toEqual([]);
  });

  it('coalesces duplicate tags across messages into one paced call', async () => {
    const calls: string[][] = [];
    const ms = [msg(['cw:s1:main']), msg(['cw:s1:main', 'cw:s2:main'], 1)];
    await drain(
      batch(ms),
      async (tags) => {
        calls.push(tags);
        return { success: true };
      },
      async () => {},
    );
    expect(calls).toEqual([['cw:s1:main', 'cw:s2:main']]);
    expect(ms.every((m) => m.acked)).toBe(true);
  });

  it('hands everything back with backoff when a purge is refused', async () => {
    const ms = [msg(['a']), msg(['b'], 1)];
    await drain(
      batch(ms),
      async () => ({ success: false }),
      async () => {},
    );
    expect(ms.every((m) => !m.acked && m.retried === backoff(1, 30, 900))).toBe(true);
  });

  it('stops after its call budget and returns the rest to the queue', async () => {
    const ms = Array.from({ length: PURGE_CALLS + 2 }, (_, i) =>
      msg(
        Array.from({ length: PURGE_TAGS }, (_, t) => `t${i}-${t}`),
        i,
      ),
    );
    let calls = 0;
    await drain(
      batch(ms),
      async () => {
        calls++;
        return { success: true };
      },
      async () => {},
    );
    expect(calls).toBe(PURGE_CALLS);
    expect(ms.filter((m) => m.acked)).toHaveLength(PURGE_CALLS);
    expect(ms.filter((m) => m.retried !== undefined)).toHaveLength(2);
  });
});

describe('purge drain with invalidation', () => {
  const recording = () => {
    const calls: [string, string[]][] = [];
    const op = (name: string) => async (tags: string[]) => {
      calls.push([name, tags]);
      return { success: true };
    };
    return { calls, ops: { purge: op('purge'), invalidate: op('invalidate') } };
  };

  it('invalidates what a publish left stale and purges what must stop being served', async () => {
    const { calls, ops } = recording();
    const ms = [msg(['cw:s1:main'], 0, 'invalidate'), msg(['cw:s2:main'], 1)];
    const drained = await drain(batch(ms), ops, async () => {});
    expect(calls).toEqual([
      ['invalidate', ['cw:s1:main']],
      ['purge', ['cw:s2:main']],
    ]);
    expect(drained).toEqual({
      purged: ['cw:s2:main'],
      invalidated: ['cw:s1:main'],
      retried: 0,
      refs: [],
    });
    expect(ms.every((m) => m.acked)).toBe(true);
  });

  it('skips an invalidation a purge in the same batch already covered', async () => {
    const { calls, ops } = recording();
    const ms = [msg(['cw:s1:main']), msg(['cw:s1:main', 'cw:s2:main'], 1, 'invalidate')];
    const drained = await drain(batch(ms), ops, async () => {});
    expect(calls).toEqual([
      ['purge', ['cw:s1:main']],
      ['invalidate', ['cw:s2:main']],
    ]);
    expect(drained.invalidated).toEqual(['cw:s2:main']);
    expect(ms.every((m) => m.acked)).toBe(true);
  });

  it('still purges a tag invalidated earlier in the batch, and reports it purged', async () => {
    const { calls, ops } = recording();
    const ms = [msg(['cw:s1:main'], 0, 'invalidate'), msg(['cw:s1:main'], 1)];
    const drained = await drain(batch(ms), ops, async () => {});
    expect(calls.map(([name]) => name)).toEqual(['invalidate', 'purge']);
    expect(drained).toEqual({ purged: ['cw:s1:main'], invalidated: [], retried: 0, refs: [] });
  });

  it('reports an invalidation the Worker could only purge as purged, so it is not warmed', async () => {
    const ms = [msg(['a'], 0, 'invalidate')];
    const drained = await drain(
      batch(ms),
      {
        purge: async () => ({ success: true }),
        invalidate: async () => ({ success: true, purged: true }),
      },
      async () => {},
    );
    expect(drained).toEqual({ purged: ['a'], invalidated: [], retried: 0, refs: [] });
  });

  it('collects what changed from the messages it settled, and only those', async () => {
    const r = (env: string) => ({
      spaceId: 's1',
      environmentId: env,
      entryIds: [],
      contentTypeApiIds: [],
      everything: true,
      eventIds: [env],
    });
    const settled = { ...msg(['cw:s1:main'], 0, 'invalidate') };
    (settled.body as { refs?: unknown }).refs = [r('main')];
    const handedBack = { ...msg(['cw:s1:other'], 1) };
    (handedBack.body as { refs?: unknown }).refs = [r('other')];
    const drained = await drain(
      batch([settled, handedBack]),
      { purge: async () => ({ success: false }), invalidate: async () => ({ success: true }) },
      async () => {},
    );
    expect(drained.refs).toEqual([r('main')]);
  });

  it('counts what it handed back, so warming can wait', async () => {
    const ms = [msg(['a'], 0, 'invalidate'), msg(['b'], 1)];
    const drained = await drain(
      batch(ms),
      { purge: async () => ({ success: false }), invalidate: async () => ({ success: true }) },
      async () => {},
    );
    expect(drained.retried).toBe(1);
    expect(drained.invalidated).toEqual(['a']);
  });

  it('purges invalidation messages where the Worker has no invalidate', async () => {
    const calls: string[][] = [];
    const ms = [msg(['a'], 0, 'invalidate'), msg(['b'], 1)];
    await drain(
      batch(ms),
      async (tags) => {
        calls.push(tags);
        return { success: true };
      },
      async () => {},
    );
    expect(calls).toEqual([['a', 'b']]);
  });
});

describe('client cache policy', () => {
  it('keeps a success privately for a minute and never keeps an error', () => {
    expect(clientCacheControl(200)).toBe(CLIENT_CACHE);
    expect(clientCacheControl(304)).toBe(CLIENT_CACHE);
    // The deprecated transform's permanent redirect to an immutable media URL.
    expect(clientCacheControl(301)).toBe(CLIENT_CACHE);
    for (const status of [302, 400, 401, 403, 404, 429, 500]) {
      expect(clientCacheControl(status), String(status)).toBe('no-store');
    }
    // A success the entrypoint marked no-store (a GraphQL answer with errors) stays no-store.
    expect(clientCacheControl(200, 'private, no-store')).toBe('no-store');
    expect(clientCacheControl(200, 'public, max-age=60, stale-while-revalidate=300')).toBe(
      CLIENT_CACHE,
    );
  });
});

describe('GraphQL answers with errors', () => {
  const body = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).buffer as ArrayBuffer;
  it('are recognised so they are never cached', () => {
    expect(hasGraphqlErrors(body({ errors: [{ message: 'boom' }], data: null }))).toBe(true);
    expect(hasGraphqlErrors(body({ data: { a: 1 } }))).toBe(false);
    expect(hasGraphqlErrors(body({ data: { a: 1 }, errors: [] }))).toBe(false);
    // Unreadable: not something to keep either.
    expect(hasGraphqlErrors(new TextEncoder().encode('not json').buffer as ArrayBuffer)).toBe(true);
  });
});
