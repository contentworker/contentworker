import type { CrawlPacer } from '@contentworker/ports';
import type { D1Like } from './exec';

/** The owner releases a paced slot only after its fetch settles. A stopped worker's
 * reservation expires after the fetch timeout plus the origin's delay. */
export function createCrawlPacer(db: D1Like): CrawlPacer {
  return {
    async acquire(origin, now, request) {
      const { id, timeoutMs, robots, delayMs } = request;
      const lease = robots || delayMs > 0;
      const row = await db
        .prepare(`
        INSERT INTO migration_origin_pacing (origin, next_at, delay_ms, lease_id)
        VALUES (?1, ?2 + ?3 + ?4, ?3, ?5)
        ON CONFLICT(origin) DO UPDATE SET
          next_at = ?2 + max(delay_ms, ?3) + CASE WHEN delay_ms > 0 OR ?5 IS NOT NULL THEN ?6 ELSE 0 END,
          lease_id = CASE WHEN delay_ms > 0 OR ?5 IS NOT NULL THEN ?7 ELSE NULL END
        WHERE next_at <= ?2
        RETURNING lease_id
      `)
        .bind(origin, now, delayMs, lease ? timeoutMs : 0, lease ? id : null, timeoutMs, id)
        .first<{ lease_id: string | null }>();
      if (row) return { leased: row.lease_id !== null };
      const state = await db
        .prepare(`
        SELECT next_at, lease_id FROM migration_origin_pacing WHERE origin = ?
      `)
        .bind(origin)
        .first<{ next_at: number; lease_id: string | null }>();
      const wait = Math.max(1, (state?.next_at ?? now) - now);
      return { waitMs: state?.lease_id ? Math.min(500, wait) : wait };
    },
    async finish(origin, id, now, delayMs) {
      await db
        .prepare(`
        UPDATE migration_origin_pacing
        SET lease_id = NULL, delay_ms = coalesce(?1, delay_ms), next_at = ?2 + coalesce(?1, delay_ms)
        WHERE origin = ?3 AND lease_id = ?4
      `)
        .bind(delayMs ?? null, now, origin, id)
        .run();
    },
  };
}
