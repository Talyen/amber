import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { makePublicSecFixture } from "./helpers/public-sec-fixture.ts";
import { publicHoldingCohortPath } from "../scripts/valuation-research-holding-collection.ts";
import { dispatchHostedPublicSec } from "../scripts/valuation-research-hosted-public-sec-dispatch.ts";
import { listHostedPublicCheckpointSeries, restoreHostedPublicCheckpoints } from "../scripts/valuation-research-public-checkpoint-store.ts";
import { scorePublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-replay.ts";
import { listHostedSecAttempts, loadHostedSecAttemptSources } from "../scripts/valuation-research-sec-attempt-store.ts";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";

const testUrl = process.env.AMBER_TEST_POSTGRES_URL;
test("dispatcher retains initial and no-new SEC sources while avoiding pre-maturity downloads", { skip: !testUrl }, async (t) => {
  const url = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const database = `amber_sec_e2e_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${database}`);
  url.pathname = `/${database}`;
  const priorUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  t.after(async () => {
    if (priorUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = priorUrl;
    try { await admin.query(`drop database ${database}`); } finally { await admin.end(); }
  });
  const setup = new Client({ connectionString: url.href });
  await setup.connect();
  try {
    for (const name of ["0023_valuation_research_source_objects.sql", "0033_valuation_research_public_checkpoints.sql",
      "0035_valuation_research_sec_attempts.sql"]) await setup.query(readFileSync(`drizzle/${name}`, "utf8"));
  } finally { await setup.end(); }
  let now = Date.parse("2027-01-05T15:00:00Z");
  t.mock.method(Date, "now", () => now);
  const root = mkdtempSync(join(tmpdir(), "amber-sec-dispatch-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = makePublicSecFixture(root);
  const captureSha = "d".repeat(64);
  let downloads = 0, captureQueries = 0;
  const ops = { schedule: fixture.schedule, publicQuarters: async () => ["2026q4"],
    head: async (quarter: string) => { captureQueries++; return quarter === "2026q4"
      ? { sequence: 1, kind: "entry" as const, parentSha256: "c".repeat(64), sha256: captureSha } : null; },
    restore: async (destination: string, quarter: string) => {
      const path = publicHoldingCohortPath(destination, quarter);
      cpSync(fixture.archive, path, { recursive: true });
      return { status: "restored" as const, quarter, path, sha256: captureSha };
    },
    download: async (path: string) => { downloads++; const bytes = fixture.sourceFiles.get(path); assert.ok(bytes, path); return bytes; },
  };
  const early = await dispatchHostedPublicSec({ ...ops, now });
  assert.equal(early.status, "waiting-for-public-sec-work");
  assert.equal(downloads, 0);
  assert.equal(captureQueries, 0);
  assert.deepEqual(await listHostedSecAttempts(), []);

  now = Date.parse("2028-01-15T15:00:00Z");
  const first = await dispatchHostedPublicSec({ ...ops, now });
  assert.equal(first.status, "checkpoint-appended");
  assert.equal(first.quarter, "2026q4");
  assert.equal(first.horizon, 1);
  const series = await listHostedPublicCheckpointSeries("2026q4");
  assert.equal(series.length, 1);
  const restored = join(root, "restored-checkpoint");
  const checkpoint = await restoreHostedPublicCheckpoints("2026q4", restored, fixture.entryHash, 1,
    fixture.formation, fixture.schedule, scorePublicCheckpointReplay);
  assert.equal(checkpoint.status, "restored");
  const receipt = JSON.parse(readFileSync(join(restored, "checkpoints", fixture.entryHash, "1", "after-root.json"), "utf8"));
  assert.equal(receipt.result.rows[0].actual.reported.revenue, 135);

  now = Date.parse("2028-01-16T16:00:00Z");
  const second = await dispatchHostedPublicSec({ ...ops, now });
  assert.equal(second.status, "no-new-comparable-public-filings");
  assert.equal((await listHostedPublicCheckpointSeries("2026q4"))[0].evidenceSha256, series[0].evidenceSha256);
  const attempts = await listHostedSecAttempts();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts.map(({ finish }) => finish?.status), ["checkpoint-appended", "no-new-comparable-public-filings"]);
  for (const { start, finish } of attempts) {
    assert.deepEqual(start.issuerIds, [fixture.issuer]);
    assert.ok(finish?.observationSha256);
    const retained = await loadHostedSecAttemptSources(start.attemptId);
    assert.ok(retained?.observationBytes);
    assert.equal(sha256(retained.observationBytes), finish.observationSha256);
    for (const bytes of fixture.sourceFiles.values()) assert.deepEqual(retained.sources.get(sha256(bytes)), bytes);
  }
  assert.equal(downloads, fixture.sourceFiles.size * 2);
});
