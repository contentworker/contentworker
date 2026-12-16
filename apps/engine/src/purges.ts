/**
 * What a batch of events leaves stale at the edge, and the purge messages that say so. Workers
 * Caching is per Worker, so delivery and media each drain their own queue: delivery responses are
 * tagged by space:environment, media responses by asset, rendition and environment.
 */
import type { AppContext } from '@contentworker/application';
import type { DomainEvent } from '@contentworker/domain';
import {
  deliveryScopeTag,
  mediaAssetTag,
  mediaCollectionTag,
  mediaEnvironmentTag,
  mediaRenditionTag,
  mediaShareLinkTag,
  PURGE_REF_IDS,
  type PurgeMessage,
  type PurgeRef,
} from '@contentworker/platform/messages';

/** Events after which a space:environment's delivery responses may be stale. */
export const PURGING_EVENTS = new Set<string>([
  // Besides the entries themselves, the sitemap (`GET …/sitemap`, `…/sitemap.xml`) lists the
  // published entries and their SEO: a publish or unpublish purges it with them.
  'entry.published',
  'entry.unpublished',
  'entries.published_bulk',
  'asset.published',
  'asset.unpublished',
  'asset.deleted',
  'asset.rights_changed',
  // Delivery lists a collection's published members (`GET …/collections/:id`), cached under the
  // scope's tag like every other delivery read: one tag, coalesced per batch.
  'asset_collection.changed',
  // Delivery serves tags and concepts (labels, slugs, counts) under the scope's tag too.
  'taxonomy.changed',
  // Delivery serves the enabled set (`GET …/redirects`) and each path's match from it.
  'redirects.changed',
  // Delivery serves menus (`GET …/menus/:handle`) resolved against published entries: a menu's
  // own change says so here, and a publish or unpublish that changes what it resolves to already
  // purges through the entry events above.
  'menus.changed',
  // Delivery serves each published type's URL pattern (`GET …/routes`), builds GraphQL from it,
  // and lists the type's entries in the sitemap by it.
  'content_type.published',
  // A deleted type leaves GraphQL, the routes and the sitemap.
  'content_type.deleted',
  'release.published',
  'environment_alias.changed',
  'environment.deleted',
  // A manual refresh: invalidated (and warmed) like a publish.
  'delivery.refresh_requested',
]);

/**
 * Events after which something a delivery response served must stop being served: their tags are
 * purged (deleted from the cache). Every other purging event only invalidates (marks stale, so
 * readers keep the previous copy for the moment a background revalidation takes, and nobody waits
 * on a cold render). A release's own event invalidates: the unpublishes it carries arrive as their
 * own `entry.unpublished` events in the same transaction.
 */
export const REVOKING_EVENTS = new Set<string>([
  'entry.unpublished',
  'asset.unpublished',
  'asset.deleted',
  'asset.rights_changed',
  // A member removed from a collection must not stay listed.
  'asset_collection.changed',
  'content_type.deleted',
  // A republished type can hide a field or a whole type from Delivery: no stale copy of it.
  'content_type.published',
  // Responses under the alias now belong to another environment.
  'environment_alias.changed',
  'environment.deleted',
]);

/**
 * Seconds before a revoked asset's media is purged a second time. A colo may still read the gate
 * entry it cached (KV's 60 s read cache) or a lagging D1 replica just after the first purge, and
 * cache the bytes again. The second purge targets these cached copies.
 */
export const REVOCATION_REPURGE_SECONDS = 90;

export interface PurgePlan {
  /** Every delivery tag left stale: invalidated, unless also in {@link deliveryRevoked}. */
  readonly delivery: Set<string>;
  /** Delivery tags purged outright: what they served must stop being served. */
  readonly deliveryRevoked: Set<string>;
  /** What changed under each delivery tag. */
  readonly refs: Map<string, MutableRef>;
  /** Purged now. */
  readonly media: Set<string>;
  /** Purged now and again after {@link REVOCATION_REPURGE_SECONDS}: what stopped being served. */
  readonly revoked: Set<string>;
}

export const newPurgePlan = (): PurgePlan => ({
  delivery: new Set(),
  deliveryRevoked: new Set(),
  refs: new Map(),
  media: new Set(),
  revoked: new Set(),
});

/**
 * Most individual collection tags per asset event before purging the environment's media tag.
 */
export const MAX_COLLECTIONS_PURGED = 100;

interface MutableRef {
  spaceId: string;
  environmentId: string;
  entryIds: Set<string>;
  contentTypeApiIds: Set<string>;
  everything: boolean;
  eventIds: Set<string>;
}

/** The entries and types an event names, or `null` when it names none (everything changed). */
function namedBy(event: DomainEvent): { entryIds: string[]; types: string[] } | null {
  switch (event.type) {
    case 'entry.published':
    case 'entry.unpublished':
    case 'entry.moved':
      return { entryIds: [event.entryId], types: [event.contentTypeApiId] };
    case 'entries.published_bulk':
    case 'release.published':
      return { entryIds: [...event.entryIds], types: [] };
    case 'content_type.published':
    case 'content_type.deleted':
      return { entryIds: [], types: [event.contentTypeApiId] };
    default:
      return null;
  }
}

function addRef(plan: PurgePlan, spaceId: string, environmentId: string, event: DomainEvent) {
  const tag = deliveryScopeTag(spaceId, environmentId);
  let ref = plan.refs.get(tag);
  if (!ref) {
    ref = {
      spaceId,
      environmentId,
      entryIds: new Set(),
      contentTypeApiIds: new Set(),
      everything: false,
      eventIds: new Set(),
    };
    plan.refs.set(tag, ref);
  }
  if (ref.eventIds.size < PURGE_REF_IDS) ref.eventIds.add(event.id);
  const named = namedBy(event);
  if (!named) {
    ref.everything = true;
    return;
  }
  for (const id of named.entryIds) ref.entryIds.add(id);
  for (const t of named.types) ref.contentTypeApiIds.add(t);
  if (ref.entryIds.size > PURGE_REF_IDS || ref.contentTypeApiIds.size > PURGE_REF_IDS) {
    ref.everything = true;
  }
}

/** The plan's refs for one message's tags, lists capped (`everything` says the rest). */
function refsFor(plan: PurgePlan, tags: readonly string[]): PurgeRef[] {
  const out: PurgeRef[] = [];
  for (const t of tags) {
    const r = plan.refs.get(t);
    if (!r) continue;
    const big = r.entryIds.size > PURGE_REF_IDS || r.contentTypeApiIds.size > PURGE_REF_IDS;
    out.push({
      spaceId: r.spaceId,
      environmentId: r.environmentId,
      entryIds: big ? [] : [...r.entryIds],
      contentTypeApiIds: big ? [] : [...r.contentTypeApiIds],
      everything: r.everything || big,
      eventIds: [...r.eventIds],
    });
  }
  return out;
}

/** Adds what `event` makes stale to `plan`. */
export async function planPurges(
  ctx: Pick<AppContext, 'store'>,
  plan: PurgePlan,
  event: DomainEvent,
): Promise<void> {
  const { spaceId, environmentId } = event.scope;
  const deliver = (space: string, env: string) => {
    plan.delivery.add(deliveryScopeTag(space, env));
    addRef(plan, space, env, event);
  };
  if (PURGING_EVENTS.has(event.type)) {
    deliver(spaceId, environmentId);
    // A republish with a new file takes the old version's URLs out of service: a response still
    // pointing at them must not be served either.
    const replaced = event.type === 'asset.published' && event.replacedVersion !== undefined;
    if (REVOKING_EVENTS.has(event.type) || replaced) {
      plan.deliveryRevoked.add(deliveryScopeTag(spaceId, environmentId));
    }
  }
  // Ingest changes what Delivery serves (its search, the measured dimensions) only for a published
  // asset; a draft's ingest leaves every delivery response as it was.
  if (event.type === 'asset.ingested' && event.published) {
    deliver(spaceId, environmentId);
  }
  // A move changes the manual order Delivery serves (`order=sys.position`) only for a published
  // entry: a draft's place is in no delivery response yet.
  if (event.type === 'entry.moved' && event.published) {
    deliver(spaceId, environmentId);
  }
  // A share page of a collection lists its members' published files: a member published or
  // unpublished makes every such page stale. (A deleted asset has left its collections by now;
  // its delete announced each one with `asset_collection.changed`.)
  if (
    event.type === 'asset.published' ||
    event.type === 'asset.unpublished' ||
    event.type === 'asset.rights_changed'
  ) {
    const collections = await ctx.store.assetCollections.collectionsOf(
      event.scope,
      event.assetId,
      MAX_COLLECTIONS_PURGED + 1,
    );
    // An asset leaving Delivery leaves its collections' pages too: purged as a revocation is (now,
    // and again once a lagging replica can no longer render it back in). A publish only adds.
    const into = event.type === 'asset.published' ? plan.media : plan.revoked;
    if (collections.length > MAX_COLLECTIONS_PURGED)
      into.add(mediaEnvironmentTag(spaceId, environmentId));
    else for (const id of collections) into.add(mediaCollectionTag(spaceId, environmentId, id));
  }
  switch (event.type) {
    case 'asset_collection.changed':
      // A member removed must not come back from a lagging replica: purged twice.
      plan.revoked.add(mediaCollectionTag(spaceId, environmentId, event.collectionId));
      break;
    case 'asset_share.revoked':
      // Its page and the files under it stop at the gateway at once (it checks the link on every
      // request); the cached page goes too, now and once every colo's KV read has expired.
      plan.revoked.add(mediaShareLinkTag(spaceId, environmentId, event.linkId));
      break;
    case 'asset.published':
      // A republish with a new file takes the old version out of Delivery: its URLs must stop
      // working, so they are purged as a revocation is (now, and again once every colo sees the
      // new gate). Otherwise a republish can still move the focal point (so a crop) under the
      // same URL.
      if (event.replacedVersion !== undefined) {
        plan.revoked.add(mediaAssetTag(spaceId, environmentId, event.assetId));
      } else {
        plan.media.add(mediaAssetTag(spaceId, environmentId, event.assetId));
      }
      break;
    case 'asset.deleted':
      if (event.collectionPurgeOverflow)
        plan.revoked.add(mediaEnvironmentTag(spaceId, environmentId));
      plan.revoked.add(mediaAssetTag(spaceId, environmentId, event.assetId));
      break;
    case 'asset.unpublished':
    // New rights change how long a cached file may be kept (an expiry caps it), and an immutable
    // response cached before must not outlive them: purged as a revocation is.
    case 'asset.rights_changed':
      plan.revoked.add(mediaAssetTag(spaceId, environmentId, event.assetId));
      break;
    case 'asset_renditions.changed': {
      // Presets belong to the space: every environment lists them, and every environment's
      // images were made with them.
      plan.revoked.add(mediaRenditionTag(spaceId, event.name));
      for (const env of await ctx.store.spaces.listEnvironments(spaceId)) {
        deliver(spaceId, env.id);
      }
      break;
    }
    case 'space_locales.changed':
      // Locale settings belong to the space: what every environment delivers changes with them
      // (a locale turned off is no longer served, nor reached by a fallback, nor in the sitemap).
      for (const env of await ctx.store.spaces.listEnvironments(spaceId)) {
        deliver(spaceId, env.id);
      }
      break;
    case 'environment.deleted':
    // Each purge step too: the last one clears the gate again (an entry written back while the
    // rows were still there), so the environment's cached media is purged after it, now and once
    // more after the delay. Cheap: one tag, coalesced per batch.
    case 'environment.purge_due':
      plan.revoked.add(mediaEnvironmentTag(spaceId, environmentId));
      break;
    default:
      break;
  }
}

/** Most tags one media purge message carries (well under a queue message's 128 KB). */
export const MEDIA_TAGS_PER_MESSAGE = 100;

const chunks = (tags: readonly string[]): string[][] => {
  const out: string[][] = [];
  for (let at = 0; at < tags.length; at += MEDIA_TAGS_PER_MESSAGE) {
    out.push(tags.slice(at, at + MEDIA_TAGS_PER_MESSAGE));
  }
  return out;
};

/** The producers the plan goes to; either may be unbound (that cache then ages out alone). */
export interface PurgeQueues {
  readonly PURGE_QUEUE?: Pick<Queue, 'send'>;
  readonly MEDIA_PURGE_QUEUE?: Pick<Queue, 'send'>;
}

/**
 * Sends the plan: up to two delivery messages (what is purged, then what is only invalidated), one
 * media message for everything stale now, and a delayed
 * one for what was revoked. Report each failed destination before rejecting the handoff.
 */
export async function sendPurges(
  queues: PurgeQueues,
  plan: PurgePlan,
  onError: (what: string, err: unknown) => void,
): Promise<void> {
  const errors: unknown[] = [];
  const failed = (what: string, err: unknown) => {
    errors.push(err);
    onError(what, err);
  };
  const sends: Promise<unknown>[] = [];
  const deliveryQueue = queues.PURGE_QUEUE;
  if (deliveryQueue) {
    // Purge calls are rationed per account, and invalidations count against the same ration: a
    // batch that must purge anything purges everything it touched in that one call (stricter, so
    // never staler) rather than spending a second on the invalidation.
    const revoked = plan.deliveryRevoked.size > 0 ? [...plan.delivery] : [];
    const stale = revoked.length > 0 ? [] : [...plan.delivery];
    if (revoked.length > 0) {
      const message: PurgeMessage = { tags: revoked, refs: refsFor(plan, revoked) };
      sends.push(
        deliveryQueue.send(message).catch((err: unknown) => failed('delivery purge', err)),
      );
    }
    if (stale.length > 0) {
      const message: PurgeMessage = { tags: stale, mode: 'invalidate', refs: refsFor(plan, stale) };
      sends.push(
        deliveryQueue.send(message).catch((err: unknown) => failed('delivery purge', err)),
      );
    }
  }
  // Revoked tags first, in messages of MEDIA_TAGS_PER_MESSAGE: a batch that touched many
  // collections can't make one message too large to send and lose the revocations with it.
  const media = [...new Set([...plan.revoked, ...plan.media])];
  const queue = queues.MEDIA_PURGE_QUEUE;
  if (media.length > 0 && queue) {
    for (const tags of chunks(media)) {
      const now: PurgeMessage = { tags };
      sends.push(queue.send(now).catch((err: unknown) => failed('media purge', err)));
    }
    for (const tags of chunks([...plan.revoked])) {
      const again: PurgeMessage = { tags };
      sends.push(
        queue
          .send(again, { delaySeconds: REVOCATION_REPURGE_SECONDS })
          .catch((err: unknown) => failed('media re-purge', err)),
      );
    }
  }
  await Promise.all(sends);
  if (errors.length) throw new AggregateError(errors, 'Purge enqueue failed');
}
