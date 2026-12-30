import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire, registerHooks } from "node:module";
import { after, test } from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/db") {
      return { url: "data:text/javascript,export const getDb = () => ({})", shortCircuit: true };
    }
    return nextResolve(specifier === "next/cache" ? "next/cache.js" : specifier, context);
  },
});
const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = "postgres://example.test/amber";
after(() => {
  hooks.deregister();
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

// Next's own cache and page contexts, because skipping nested lookups is its behavior.
Object.assign(globalThis, { AsyncLocalStorage });
const require = createRequire(import.meta.url);
const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external");
const { workUnitAsyncStorage } = require("next/dist/server/app-render/work-unit-async-storage.external");
const { attachPageTags, cachedDbQuery, cachedDerived } = await import("../src/data/db-cache.ts");

const entries = new Map<string, unknown>();
let stale = false;
const incrementalCache = {
  generateSimpleCacheKey: async (key: string) => key,
  get: async (key: string) => entries.has(key) ? { value: entries.get(key), isStale: stale } : null,
  set: async (key: string, value: unknown) => { entries.set(key, value); },
};

async function renderPage<T>(read: () => Promise<T>) {
  const work = { route: "/page", incrementalCache, pendingRevalidates: {} as Record<string, Promise<unknown>> };
  const page = { type: "prerender-legacy", revalidate: 604800, tags: null as string[] | null };
  const value = await workAsyncStorage.run(work, () => workUnitAsyncStorage.run(page, read));
  await Promise.all(Object.values(work.pendingRevalidates));
  return { value, tags: page.tags };
}

test("a derived entry reads the cached index without adding its tags to the page", async () => {
  let queries = 0;
  const index = () => cachedDbQuery({
    key: ["index"],
    tags: ["companies", "arena"],
    query: async () => { queries++; return ["AAPL", "MSFT", "NVDA"].slice(0, queries + 1); },
    fallback: () => [],
  });
  const sector = (name: string) => cachedDerived({
    key: ["sector", name],
    tags: ["companies"],
    build: async () => cachedDerived({
      key: ["sector-size", name],
      tags: ["companies"],
      build: async () => (await index()).length,
    }),
  });

  assert.deepEqual((await renderPage(index)).value, ["AAPL", "MSFT"]);
  assert.deepEqual(await renderPage(() => sector("Software")), { value: 2, tags: ["companies"] });
  assert.equal((await renderPage(() => sector("Energy"))).value, 2);
  assert.equal(queries, 1);
  assert.equal(entries.size, 5);

  stale = true;
  assert.equal((await renderPage(() => sector("Utilities"))).value, 3, "an expired index is refreshed before it is stored in a new entry");
  assert.equal(queries, 2);
});

test("detachPageTags keeps coarse Data Cache tags off the page while attachPageTags registers granular tags", async () => {
  stale = false;
  let queries = 0;
  const readGroup = () => cachedDbQuery({
    key: ["market-group-test", "A"],
    tags: ["companies", "market-fundamentals-A"],
    detachPageTags: true,
    query: async () => { queries++; return { AAPL: 1, ABNB: 2 }; },
    fallback: () => null,
  });

  const rendered = await renderPage(async () => {
    const group = await readGroup();
    attachPageTags(["ticker-fundamentals-AAPL", "ticker-filings-AAPL", "ticker-fundamentals-AAPL"]);
    return group?.AAPL ?? null;
  });
  assert.deepEqual(rendered, {
    value: 1,
    tags: ["ticker-fundamentals-AAPL", "ticker-filings-AAPL"],
  });
  assert.equal(queries, 1);
});

test("a detached derived entry leaves its tags off the page", async () => {
  stale = false;
  let builds = 0;
  const directory = () => cachedDerived({
    key: ["directory-test"],
    tags: ["companies"],
    detachPageTags: true,
    build: async () => { builds++; return ["AAPL"]; },
  });

  assert.deepEqual(await renderPage(directory), { value: ["AAPL"], tags: null });
  assert.deepEqual(await renderPage(directory), { value: ["AAPL"], tags: null });
  assert.equal(builds, 1);
});
