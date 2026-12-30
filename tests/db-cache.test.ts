import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, beforeEach, test } from "node:test";

interface CacheCall {
  key: string[];
  options: { revalidate?: number; tags?: string[] };
  source: string;
}

const state = {
  db: { id: "mock-db" } as object | null,
  cacheCalls: [] as CacheCall[],
  throwInCache: null as Error | null,
};

(globalThis as Record<string, unknown>).__amberDbCacheTestState = state;

const modules = new Map([
  [
    "next/cache",
    `export function unstable_cache(fn, key, options) {
      const s = globalThis.__amberDbCacheTestState;
      s.cacheCalls.push({ key, options, source: fn.toString() });
      return async () => {
        if (s.throwInCache) throw s.throwInCache;
        return fn();
      };
    }`,
  ],
  [
    "@/db",
    `export function getDb() {
      return globalThis.__amberDbCacheTestState.db;
    }`,
  ],
]);

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = modules.get(specifier);
    return source === undefined
      ? nextResolve(specifier, context)
      : {
          url: "data:text/javascript," + encodeURIComponent(source),
          shortCircuit: true,
        };
  },
});

after(() => {
  hooks.deregister();
  delete (globalThis as Record<string, unknown>).__amberDbCacheTestState;
});

const {
  DAILY_DATA_REVALIDATE_SECONDS,
  cachedDbQuery,
  cachedDerived,
  isDbAvailable,
  recordDbError,
  resetDbErrorBackoffForTest,
} = await import("../src/data/db-cache.ts");

const originalDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
  process.env.DATABASE_URL = "postgres://example.test/amber";
  state.db = { id: "mock-db" };
  state.cacheCalls = [];
  state.throwInCache = null;
  resetDbErrorBackoffForTest();
});

after(() => {
  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("recordDbError activates a 5-minute backoff for Neon quota errors including nested causes", () => {
  const t0 = 1_700_000_000_000;
  assert.equal(isDbAvailable(t0), true);

  recordDbError(new Error("connection reset"), t0);
  assert.equal(isDbAvailable(t0), true);

  const nested = new Error("query failed", {
    cause: new Error("fetch failed", {
      cause: new Error("HTTP status 402: Exceeded the quota"),
    }),
  });
  recordDbError(nested, t0);
  assert.equal(isDbAvailable(t0 + 60_000), false);
  assert.equal(isDbAvailable(t0 + 5 * 60_000), true);
});

test("cachedDbQuery bypasses unstable_cache and calls fallback when DB is unavailable", async () => {
  delete process.env.DATABASE_URL;
  let queried = false;
  const result = await cachedDbQuery({
    key: ["test-key"],
    tags: ["companies"],
    query: async () => {
      queried = true;
      return "from-db";
    },
    fallback: () => "from-static",
  });

  assert.equal(result, "from-static");
  assert.equal(queried, false);
  assert.equal(state.cacheCalls.length, 0);
});

test("cachedDbQuery forwards key, revalidate, and optional tags to unstable_cache", async () => {
  const tagged = await cachedDbQuery<{ ok: boolean; db: unknown }>({
    key: ["amber-company-v8", "AAPL"],
    tags: ["companies", "ticker-AAPL"],
    query: async (db) => ({ ok: true, db }),
    fallback: () => ({ ok: false, db: null }),
  });
  assert.equal(tagged.ok, true);
  assert.deepEqual({ ...state.cacheCalls[0], source: undefined }, {
    key: ["amber-company-v8", "AAPL"],
    options: { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["companies", "ticker-AAPL"] },
    source: undefined,
  });

  await cachedDbQuery({
    key: ["amber-company-og-v1", "AAPL"],
    query: async () => "og",
    fallback: () => "fallback",
  });
  assert.deepEqual({ ...state.cacheCalls[1], source: undefined }, {
    key: ["amber-company-og-v1", "AAPL"],
    options: { revalidate: DAILY_DATA_REVALIDATE_SECONDS },
    source: undefined,
  });
  assert.equal("tags" in state.cacheCalls[1].options, false);
});

test("cachedDbQuery falls back on error and records Neon quota backoff", async () => {
  const result = await cachedDbQuery({
    key: ["amber-tickers"],
    tags: ["companies"],
    query: async () => {
      throw new Error("HTTP status 402");
    },
    fallback: () => ["AAPL", "MSFT"],
  });

  assert.deepEqual(result, ["AAPL", "MSFT"]);
  assert.equal(isDbAvailable(), false);
});

test("cachedDbQuery fallbackOnNull falls back for null but preserves empty arrays", async () => {
  const missing = await cachedDbQuery<string[] | null>({
    key: ["amber-diffs", "MISSING"],
    query: async () => null,
    fallback: () => ["static-diff"],
    fallbackOnNull: true,
  });
  assert.deepEqual(missing, ["static-diff"]);

  const presentButEmpty = await cachedDbQuery<string[] | null>({
    key: ["amber-diffs", "EMPTY"],
    query: async () => [],
    fallback: () => ["static-diff"],
    fallbackOnNull: true,
  });
  assert.deepEqual(presentButEmpty, []);
});

test("cachedDerived skips cache when DB is unavailable and falls back on cache errors", async () => {
  delete process.env.DATABASE_URL;
  let builds = 0;
  const uncached = await cachedDerived({
    key: ["amber-derived"],
    tags: ["companies"],
    build: async () => {
      builds++;
      return { count: builds };
    },
  });
  assert.deepEqual(uncached, { count: 1 });
  assert.equal(state.cacheCalls.length, 0);

  process.env.DATABASE_URL = "postgres://example.test/amber";
  state.throwInCache = new Error("HTTP status 402");
  const recovered = await cachedDerived({
    key: ["amber-derived"],
    tags: ["companies"],
    build: async () => {
      builds++;
      return { count: builds };
    },
  });
  assert.deepEqual(recovered, { count: 2 });
  assert.equal(state.cacheCalls.length, 1);
  assert.equal(isDbAvailable(), false);
});

test("cachedDbQuery shares one in-flight query per key and queries again once it settles", async () => {
  let queries = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const read = (ticker: string) => cachedDbQuery({
    key: ["amber-shared", ticker],
    query: async () => {
      queries++;
      await gate;
      return ticker;
    },
    fallback: () => "fallback",
  });

  const reads = [read("AAPL"), read("AAPL"), read("MSFT")];
  release();
  assert.deepEqual(await Promise.all(reads), ["AAPL", "AAPL", "MSFT"]);
  assert.equal(queries, 2);
  await read("AAPL");
  assert.equal(queries, 3);
});

test("cachedDbQuery gives every concurrent caller its fallback when a shared query fails", async () => {
  const read = () => cachedDbQuery({
    key: ["amber-shared-failure"],
    query: async (): Promise<string> => { throw new Error("connection reset"); },
    fallback: () => "static",
  });
  assert.deepEqual(await Promise.all([read(), read()]), ["static", "static"]);
});

test("cached reads are identified by their key rather than minified callback source", async () => {
  await cachedDbQuery({ key: ["amber-a"], query: async () => 1, fallback: () => 0 });
  await cachedDerived({ key: ["amber-b"], build: async () => "a differently compiled callback" });
  assert.deepEqual(state.cacheCalls.map((call) => call.source), ["amber-shared-cache", "amber-shared-cache"]);
});
