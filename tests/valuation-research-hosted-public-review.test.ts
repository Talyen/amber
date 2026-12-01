import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runHostedPublicQuarterlyReview } from "../scripts/valuation-research-hosted-public-review.ts";
import { validateHostedQuarterlyReview } from "../scripts/valuation-research-public-review-store.ts";

test("a hosted runner catches a missing freeze and does not republish unchanged review evidence", async () => {
  let stored: Buffer | undefined;
  let verified = 0;
  let hasCheckpoint = false;
  const operations = {
    head: async () => null,
    checkpoints: async () => hasCheckpoint,
    verify: async () => { verified++; },
    reviews: async (root: string, quarter: string) => {
      if (!stored) return { status: "missing" as const, quarter };
      const directory = join(root, "public-shadow-quarterly-reviews");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, quarter + ".json"), stored);
      return { status: "restored" as const, quarter, revisions: 0,
        sha256: validateHostedQuarterlyReview(quarter, stored).sha256,
        hostedInputsSha256: JSON.parse(stored.toString("utf8")).hostedInputsSha256 };
    },
    save: async (quarter: string, bytes: Buffer) => {
      assert.equal(stored, undefined);
      stored = bytes;
      return { ...validateHostedQuarterlyReview(quarter, bytes), status: "stored" as const };
    },
  };
  assert.equal((await runHostedPublicQuarterlyReview(true, Date.parse("2026-12-10T15:00:00Z"), operations)).quarter, null);
  assert.equal(verified, 1);
  assert.equal((await runHostedPublicQuarterlyReview(false, Date.parse("2027-01-04T12:00:00Z"), operations)).status,
    "waiting-for-quarterly-review");
  assert.equal(stored, undefined);
  const first = await runHostedPublicQuarterlyReview(false, Date.parse("2027-01-11T15:00:00Z"), operations);
  assert.equal(first.status, "quarterly-review-archived");
  assert.equal(first.quarter, "2026q4");
  assert.ok(stored);
  const report = JSON.parse((stored as Buffer).toString("utf8"));
  assert.equal(report.formations[0].status, "missing-freeze");
  assert.equal((await runHostedPublicQuarterlyReview(false, Date.parse("2027-01-12T15:00:00Z"), operations)).status,
    "quarterly-review-current");
  hasCheckpoint = true;
  await assert.rejects(runHostedPublicQuarterlyReview(false, Date.parse("2027-01-12T15:00:00Z"), operations), /requires qualified replay/);
  assert.equal(JSON.parse((stored as Buffer).toString("utf8")).formations[0].status, "missing-freeze");
});

test("checkpoint gate fails closed and detects only relevant private cohorts", { skip: !process.env.AMBER_TEST_POSTGRES_URL }, async (t) => {
  const { randomUUID } = await import("node:crypto");
  const { Client } = await import("pg");
  const { hasHostedPublicCheckpoints } = await import("../scripts/valuation-research-hosted-public-review.ts");
  const original = process.env.DATABASE_URL;
  const url = new URL(process.env.AMBER_TEST_POSTGRES_URL!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const database = `amber_checkpoint_gate_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${database}`);
  url.pathname = `/${database}`;
  process.env.DATABASE_URL = url.href;
  t.after(async () => {
    if (original === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = original;
    try { await admin.query(`drop database ${database}`); } finally { await admin.end(); }
  });
  await assert.rejects(hasHostedPublicCheckpoints(["2026q4"]));
  const client = new Client({ connectionString: url.href });
  await client.connect();
  try {
    await client.query("create table valuation_research_public_checkpoints (quarter text not null)");
    assert.equal(await hasHostedPublicCheckpoints(["2026q4"]), false);
    await client.query("insert into valuation_research_public_checkpoints values ('2027q1')");
    assert.equal(await hasHostedPublicCheckpoints(["2026q4"]), false);
    assert.equal(await hasHostedPublicCheckpoints(["2026q4", "2027q1"]), true);
  } finally { await client.end(); }
});
