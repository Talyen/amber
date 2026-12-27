import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { Client } from "pg";

const testPostgresUrl = process.env.AMBER_TEST_POSTGRES_URL;
export const skipWithoutPostgres = !testPostgresUrl && "Set AMBER_TEST_POSTGRES_URL to a local Postgres server";

export function readMigration(file: string) {
  return readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), "utf8");
}

export async function createTestDatabase(t: TestContext, prefix: "amber_test" | "amber_browser" = "amber_test") {
  const server = new URL(testPostgresUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(server.hostname), "Use a local Postgres server.");
  const name = `${prefix}_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: server.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  const url = new URL(server.href);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.href, query_timeout: 10_000 });
  t.after(async () => {
    await client.end().catch(() => {});
    try { await admin.query(`DROP DATABASE ${name}`); } finally { await admin.end(); }
  });
  await client.connect();
  return { url, client };
}
