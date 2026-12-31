import assert from "node:assert/strict";
import { createTestDatabase, readMigration, skipWithoutPostgres } from "./helpers/postgres.ts";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/neon-http";
import { Client } from "pg";
import { deleteActiveArenaEntry } from "../src/data/arena-entry.ts";
import { isArenaHandleConflict } from "../src/lib/arena-handle.ts";

test("Postgres serializes case-insensitive Arena handle claims across profile and portfolio writes", {
  skip: skipWithoutPostgres,
}, async (t) => {
  const { client, url } = await createTestDatabase(t);
  await client.query(`
    CREATE TABLE public."user" (id text PRIMARY KEY, handle text);
    CREATE TABLE public.arena_portfolios (id text PRIMARY KEY, user_id text, handle text NOT NULL);
    INSERT INTO public."user" (id) VALUES ('a'), ('b');
    INSERT INTO public.arena_portfolios VALUES ('bot', NULL, 'bot_handle');
  `);
  const migration = readMigration("0003_arena_handle_ownership.sql");
  await client.query(migration);
  await client.query(migration);

  // Both claims must be pending before either deferred constraint runs.
  const rival = new Client({ connectionString: url.href, query_timeout: 10_000 });
  await rival.connect();
  try {
    await client.query(`BEGIN; UPDATE public."user" SET handle = 'Claim' WHERE id = 'a'`);
    await rival.query(`BEGIN; INSERT INTO public.arena_portfolios VALUES ('entry', 'b', 'cLaIm')`);
    const claims = await Promise.allSettled([client.query("COMMIT"), rival.query("COMMIT")]);
    assert.equal(claims.filter(result => result.status === "fulfilled").length, 1);
    const rejected = claims.find(result => result.status === "rejected");
    assert.ok(isArenaHandleConflict(rejected?.reason));
  } finally {
    await rival.end();
  }

  await assert.rejects(client.query(`UPDATE public."user" SET handle = 'BOT_HANDLE' WHERE id = 'a'`), isArenaHandleConflict);
  await client.query(`BEGIN;
    UPDATE public."user" SET handle = 'second' WHERE id = 'a';
    INSERT INTO public.arena_portfolios VALUES ('archive', 'a', 'Second');
    COMMIT;`);
  await assert.rejects(client.query(`UPDATE public."user" SET handle = 'SECOND' WHERE id = 'b'`), isArenaHandleConflict);
});

test("withdrawal deletes only the selected user's open community entry, including legacy UTC dates", {
  skip: skipWithoutPostgres,
}, async (t) => {
  const { client } = await createTestDatabase(t);
  await client.query(`
    CREATE TABLE arena_portfolios (id text PRIMARY KEY, user_id text, handle text, is_bot integer,
      final_return_pct real, period_key text, locked_at timestamptz);
    INSERT INTO arena_portfolios VALUES
      ('active', 'a', 'Alice', 0, null, '2026-11', null),
      ('rival', 'b', 'Bob', 0, null, '2026-11', null),
      ('bot', 'a', 'Bot', 1, null, '2026-11', null),
      ('closed', 'a', 'Alice', 0, 0, '2026-11', null),
      ('past', 'a', 'Alice', 0, null, '2026-10', null),
      ('legacy', 'a', 'Alice', 0, null, null, '2026-10-31 22:00:00-07');
  `);
  async function withdraw(id: string) {
    const { sql, params } = deleteActiveArenaEntry(drizzle.mock(), "a", "2026-11", id).toSQL();
    return (await client.query(sql, params)).rows;
  }
  for (const id of ["rival", "bot", "closed", "past", "unknown"]) {
    assert.deepEqual(await withdraw(id), [], id);
  }
  assert.deepEqual(await withdraw("active"), [{ id: "active", handle: "Alice" }]);
  assert.deepEqual(await withdraw("active"), []);
  assert.deepEqual(await withdraw("legacy"), [{ id: "legacy", handle: "Alice" }]);
  const remaining = await client.query("SELECT id FROM arena_portfolios ORDER BY id");
  assert.deepEqual(remaining.rows.map(row => row.id), ["bot", "closed", "past", "rival"]);
});
