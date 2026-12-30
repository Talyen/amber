import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { after, type TestContext } from "node:test";
import { neonConfig } from "@neondatabase/serverless";
import type { Client } from "pg";

// Like Next, keep successful results and store nothing when the read throws.
const nextCache = `const stored = new Map();
export const unstable_cache = (fn, key) => async (...args) => {
  const id = JSON.stringify([key, args]);
  if (!stored.has(id)) stored.set(id, await fn(...args));
  return stored.get(id);
};`;
const sourceRoot = new URL("../../src/", import.meta.url).href;

/** Resolves app imports the way Next does, replacing the given modules with source text. */
export function loadAppSource(replacements: Record<string, string>) {
  const modules = new Map(Object.entries({ "next/cache": nextCache, ...replacements }));
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const source = modules.get(specifier);
      if (source !== undefined) {
        return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
      }
      const alias = specifier.startsWith("@/");
      if (!alias && !(specifier.startsWith(".") && context.parentURL?.startsWith(sourceRoot))) {
        return nextResolve(specifier, context);
      }
      const base = alias ? new URL(specifier.slice(2), sourceRoot) : new URL(specifier, context.parentURL);
      const suffix = ["", ".ts", ".tsx", "/index.ts"].find((ending) =>
        /\.\w+$/.test(base.pathname + ending) && existsSync(new URL(base.href + ending)));
      return nextResolve(base.href + (suffix ?? ""), context);
    },
  });
  after(() => hooks.deregister());

  const originalDatabaseUrl = process.env.DATABASE_URL;
  after(() => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });
}

/** Sends the app's Neon queries to a local Postgres client. */
export function connectNeon(t: TestContext, client: Client) {
  const originalNeonFetch = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = originalNeonFetch; });
  const run = async ({ query, params }: { query: string; params: unknown[] }) => {
    const { rows, fields, command, rowCount } = await client.query({
      text: query, values: params, rowMode: "array", types: { getTypeParser: () => (value: string) => value },
    });
    return { rows, fields, command, rowCount };
  };
  neonConfig.fetchFunction = async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    if (!body.queries) return Response.json(await run(body));
    const results = [];
    for (const query of body.queries) results.push(await run(query));
    return Response.json({ results });
  };
  process.env.DATABASE_URL = "postgresql://fixture:fixture@fixture.example/database";
}
