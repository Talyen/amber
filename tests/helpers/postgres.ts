import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { Client } from "pg";

export const testPostgresUrl = process.env.AMBER_TEST_POSTGRES_URL;
export const skipWithoutPostgres = !testPostgresUrl && "Set AMBER_TEST_POSTGRES_URL to a local Postgres server";

export function readMigration(file: string) {
  return readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), "utf8");
}

/**
 * Creates a throwaway database on the local test server, applies the named
 * drizzle migrations (twice with `applyTwice`, to prove they are idempotent),
 * points DATABASE_URL at it, and drops it when the test finishes. The browser
 * Postgres preload only accepts databases named with the `amber_browser` prefix.
 */
export async function createTestDatabase(t: TestContext, options: { migrations?: string[]; applyTwice?: boolean; prefix?: string } = {}) {
  const server = new URL(testPostgresUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(server.hostname), "Use a local Postgres server.");
  const name = `${options.prefix ?? "amber_test"}_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: server.href });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const url = new URL(server.href);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.href });
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  t.after(async () => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    await client.end().catch(() => {});
    try { await admin.query(`drop database ${name}`); } finally { await admin.end(); }
  });
  await client.connect();
  for (let pass = 0; pass < (options.applyTwice ? 2 : 1); pass++) {
    for (const file of options.migrations ?? []) await client.query(readMigration(file));
  }
  return { url, client };
}
