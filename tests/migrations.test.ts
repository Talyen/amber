import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { MIGRATION_FILES } from "../scripts/migrate-db.ts";

test("all drizzle SQL migrations are registered in version order in scripts/migrate-db.ts", () => {
  const drizzleDir = new URL("../drizzle/", import.meta.url);
  const diskFiles = readdirSync(drizzleDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const registered: string[] = [...MIGRATION_FILES];
  const uniqueRegistered = new Set(registered);
  assert.equal(uniqueRegistered.size, registered.length, "Duplicate migration entry in MIGRATION_FILES.");

  const missing = diskFiles.filter((file) => !uniqueRegistered.has(file));
  const extra = registered.filter((file) => !diskFiles.includes(file));
  assert.deepEqual(missing, [], `Unregistered drizzle migration(s): ${missing.join(", ")}`);
  assert.deepEqual(extra, [], `Missing drizzle file(s) referenced by migrate-db.ts: ${extra.join(", ")}`);

  let previousPrefix = 0;
  for (const file of registered) {
    const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(file);
    assert.ok(match, `Migration filename must match NNNN_snake_case.sql: ${file}`);
    const prefix = Number(match[1]);
    assert.ok(
      prefix > previousPrefix,
      `Migration ${file} is out of order (prefix ${prefix} <= ${previousPrefix}).`
    );
    previousPrefix = prefix;
  }
});

test("all drizzle SQL migrations use idempotent DDL", () => {
  const drizzleDir = new URL("../drizzle/", import.meta.url);
  const violations: string[] = [];

  for (const file of MIGRATION_FILES) {
    const raw = readFileSync(new URL(file, drizzleDir), "utf8");
    const sql = raw
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--[^\n]*/g, " ");

    const checks: Array<[string, RegExp]> = [
      ["CREATE TABLE without IF NOT EXISTS", /\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/i],
      ["CREATE INDEX without IF NOT EXISTS", /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/i],
      ["ADD COLUMN without IF NOT EXISTS", /\bADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS\b)/i],
      ["CREATE FUNCTION without OR REPLACE", /\bCREATE\s+FUNCTION\b/i],
    ];
    for (const [label, pattern] of checks) {
      if (pattern.test(sql)) violations.push(`${file}: ${label}`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Non-idempotent DDL found in drizzle/ migrations:\n${violations.join("\n")}`
  );
});

test("migrate-db.ts enforces single-transaction apply, documented timeouts, and production Vercel target", () => {
  const source = readFileSync(new URL("../scripts/migrate-db.ts", import.meta.url), "utf8");
  assert.match(source, /sql\.transaction\(/);
  assert.match(source, /set local lock_timeout = '5s'/);
  assert.match(source, /set local statement_timeout = '20s'/);
  assert.match(source, /"--project=amber"/);
  assert.match(source, /"--scope=talyen-s-projects"/);
});
