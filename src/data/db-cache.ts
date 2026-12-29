import { metric } from "@vercel/functions";
import { unstable_cache } from "next/cache";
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

export interface CachedDbQueryOptions<T> {
  key: string[];
  tags?: readonly string[];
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
  query,
  fallback,
  fallbackOnNull = false,
}: CachedDbQueryOptions<T>): Promise<T> {
  const db = isDbAvailable() ? getDb() : null;
  if (!db) return fallback();

  const cachedFetch = unstable_cache(
    () => query(db),
    key,
    buildCacheOptions(tags)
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
  build: () => Promise<T>;
}

/**
 * Caches a derived projection built from other repository readers when the DB
 * is active, falling back to an uncached build on DB or cache errors.
 */
export async function cachedDerived<T>({
  key,
  tags,
  build,
}: CachedDerivedOptions<T>): Promise<T> {
  if (!isDbAvailable()) return build();

  const cachedFetch = unstable_cache(build, key, buildCacheOptions(tags));
  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return build();
  }
}
