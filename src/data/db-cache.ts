import { metric } from "@vercel/functions";
import { unstable_cache } from "next/cache";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external.js";
import { getDb } from "@/db";

export type AmberDb = NonNullable<ReturnType<typeof getDb>>;

// Market/SEC data refreshes via GitHub Actions, which calls POST /api/revalidate
// to bust these tags immediately after ingestion.
export const DAILY_DATA_REVALIDATE_SECONDS = 604800;

const NEON_QUOTA_BACKOFF_MS = 5 * 60 * 1000;
let neonQuotaBackoffUntil = 0;

function isNeonQuotaError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth++) {
    const message =
      current instanceof Error
        ? current.message
        : typeof current === "string"
          ? current
          : "";
    if (
      message.includes("HTTP status 402") ||
      message.toLowerCase().includes("exceeded the quota")
    ) {
      return true;
    }
    current =
      typeof current === "object" && current !== null && "cause" in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

export function recordDbError(err: unknown, now = Date.now()) {
  if (isNeonQuotaError(err)) {
    neonQuotaBackoffUntil = now + NEON_QUOTA_BACKOFF_MS;
    metric("db.neon_quota_backoff", 1);
  }
}

export function isDbAvailable(now = Date.now()): boolean {
  return Boolean(process.env.DATABASE_URL) && now >= neonQuotaBackoffUntil;
}

export function resetDbErrorBackoffForTest() {
  neonQuotaBackoffUntil = 0;
}

function buildCacheOptions(tags?: readonly string[]) {
  return tags && tags.length > 0
    ? { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: [...tags] }
    : { revalidate: DAILY_DATA_REVALIDATE_SECONDS };
}

/**
 * Next skips the cache lookup for an unstable_cache call made inside another one, so a
 * derived entry would query Neon again for an index that is already cached. Give those
 * reads a throwaway prerender context: they are looked up and stored like any other read,
 * an expired entry is refreshed before the derived entry keeps it, and their tags stay off
 * the page, which only refreshes on the tags its own reads declare.
 *
 * unstable_cache adds the callback's source text to its key. Minified names differ
 * between page and route bundles and between builds, so identical reads would get
 * separate entries and query Neon again. Identify the callback by its key instead.
 * Entries now outlive releases: bump the version in `key` when the stored shape changes.
 */
export function sharedCache<Args extends unknown[], T>(
  fn: (...args: Args) => Promise<T>,
  key: string[],
  options: { revalidate: number; tags?: string[]; detachPageTags?: boolean }
): (...args: Args) => Promise<T> {
  const { detachPageTags = false, ...cacheOptions } = options;
  const callback = Object.assign((...args: Args) => fn(...args), { toString: () => "amber-shared-cache" });
  const cached = unstable_cache(callback, key, cacheOptions);
  return (...args) => {
    const store = workUnitAsyncStorage.getStore();
    return store && (detachPageTags || store.type === "unstable-cache")
      ? workUnitAsyncStorage.run(
          {
            type: "prerender-legacy",
            phase: store.phase,
            implicitTags: store.implicitTags ?? { tags: [], expirationsByCacheKind: new Map() },
            rootParams: {},
            revalidate: cacheOptions.revalidate,
            expire: cacheOptions.revalidate,
            stale: 0,
            tags: null,
          },
          () => cached(...args),
        )
      : cached(...args);
  };
}

/**
 * Registers granular cache tags on the current prerender/ISR page without
 * creating a separate Data Cache entry for each tag combination.
 */
export function attachPageTags(tags: readonly string[]) {
  if (tags.length === 0) return;
  const store = workUnitAsyncStorage.getStore();
  if (!store || !("tags" in store)) return;
  const collected = store.tags;
  if (collected === null) {
    store.tags = [...new Set(tags)];
    return;
  }
  for (const tag of tags) {
    if (!collected.includes(tag)) {
      collected.push(tag);
    }
  }
}

const inFlightQueries = new Map<string, Promise<unknown>>();

/**
 * unstable_cache does not coalesce concurrent misses, so a build or traffic
 * burst would otherwise send the same query once per page. Share it inside the
 * cached callback so every caller still registers its own cache tags. Entries that
 * store the same rows under different tags can share one query by sharing a key.
 */
export function shareInFlight<T>(key: string[], query: () => Promise<T>): Promise<T> {
  const id = JSON.stringify(key);
  const running = inFlightQueries.get(id) as Promise<T> | undefined;
  if (running) return running;
  const started = query().finally(() => inFlightQueries.delete(id));
  inFlightQueries.set(id, started);
  return started;
}

export interface CachedDbQueryOptions<T> {
  key: string[];
  tags?: readonly string[];
  /**
   * Keeps Data Cache invalidation tags off the rendering page so callers can
   * attach finer-grained per-entity page tags via attachPageTags().
   */
  detachPageTags?: boolean;
  query: (db: AmberDb) => Promise<T>;
  fallback: () => Promise<T> | T;
  /**
   * When true, a cached null result still falls through to fallback().
   * Useful for permalink or per-company lookups that cache null DB misses
   * while keeping bundled static snapshots available.
   */
  fallbackOnNull?: boolean;
}

/**
 * Runs a DB-backed query through Next's unstable_cache when the database is
 * available, recording Neon quota errors for backoff and falling back cleanly
 * whenever the DB is unavailable or throws.
 */
export async function cachedDbQuery<T>({
  key,
  tags,
  detachPageTags = false,
  query,
  fallback,
  fallbackOnNull = false,
}: CachedDbQueryOptions<T>): Promise<T> {
  const db = isDbAvailable() ? getDb() : null;
  if (!db) return fallback();

  const cachedFetch = sharedCache(
    () => shareInFlight(key, () => query(db)),
    key,
    { ...buildCacheOptions(tags), detachPageTags }
  );

  try {
    const result = await cachedFetch();
    if (fallbackOnNull && result === null) {
      return fallback();
    }
    return result;
  } catch (err) {
    recordDbError(err);
    return fallback();
  }
}

export interface CachedDerivedOptions<T> {
  key: string[];
  tags?: readonly string[];
  /** Refreshes the entry with its tags without also purging the pages that read it. */
  detachPageTags?: boolean;
  build: () => Promise<T>;
}

/**
 * Caches a derived projection built from other repository readers when the DB
 * is active, falling back to an uncached build on DB or cache errors.
 */
export async function cachedDerived<T>({
  key,
  tags,
  detachPageTags = false,
  build,
}: CachedDerivedOptions<T>): Promise<T> {
  if (!isDbAvailable()) return build();

  const cachedFetch = sharedCache(build, key, { ...buildCacheOptions(tags), detachPageTags });
  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return build();
  }
}
