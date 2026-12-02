import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Client } from "pg";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { beginHostedSecAttempt, finishHostedSecAttempt, listHostedSecAttempts, loadHostedSecAttemptSources,
  orderDueSecAttempts, orderDueSecIssuers, verifyHostedSecAttemptAccess, withHostedSecAttemptLock,
  type SecAttemptScope, type SecAttemptStart } from "../scripts/valuation-research-sec-attempt-store.ts";

const scope: SecAttemptScope = { series: "public", quarter: "2026q4", entrySha256: "a".repeat(64),
  decisionSha256: "b".repeat(64), horizon: 1 };
const ids = Array.from({ length: 30 }, (_, index) => String(index + 1).padStart(10, "0"));
const older = "2027-12-31T23:00:00.000Z", now = Date.parse("2028-01-03T18:00:00Z");
const makeStart = (scope: SecAttemptScope, issuerIds: string[], startedAt = older): SecAttemptStart => ({ ...scope,
  schemaVersion: 1, phase: "started", attemptId: randomUUID(), startedAt, issuerIds });

test("fair ordering rotates issuers and cohorts including abandoned attempts", (t) => {
  t.mock.method(Date, "now", () => now);
  const first = makeStart(scope, ids.slice(0, 24), "2028-01-03T17:00:00.000Z");
  const policy = { minimumRetryMs: 0, maximumDailyAttempts: 1, maximumIssuers: 24 };
  assert.deepEqual(orderDueSecIssuers(scope, ids, [first], now, policy), ids.slice(24));
  const nextDay = Date.parse("2028-01-04T18:00:00Z");
  const retry = orderDueSecIssuers(scope, ids, [first], nextDay, policy);
  assert.deepEqual(retry.slice(0, 6), ids.slice(24));
  assert.equal(retry.length, 24);
  const newer = { ...scope, quarter: "2027q1" }, product = { ...scope, series: "product" as const };
  const tasks = [scope, newer, product].map((item) => ({ ...item, maturedAt: "2027-12-31T21:00:00.000Z" }));
  const ordered = orderDueSecAttempts(tasks, [first], now, { minimumRetryMs: 0, maximumDailyAttempts: 1 });
  assert.deepEqual(ordered.map((item) => `${item.series}/${item.quarter}`), ["product/2026q4", "public/2027q1"]);
  assert.deepEqual(orderDueSecAttempts(tasks, [first], now, { minimumRetryMs: 0, maximumDailyAttempts: 2 }).at(-1), tasks[0]);
  assert.throws(() => orderDueSecIssuers(scope, [...ids, ids[0]], [], now, policy), /distinct ten-digit CIKs/);
});

const url = process.env.AMBER_TEST_POSTGRES_URL;
test("SEC attempts retain sanitized partial and no-new sources, failures and abandoned starts", { skip: !url }, async (t) => {
  const parsed = new URL(url!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  const admin = new Client({ connectionString: url });
  await admin.connect();
  const name = `amber_secattempt_${randomUUID().replaceAll("-", "")}`;
  try { await admin.query(`create database ${name}`); }
  catch (error) { await admin.end(); throw error; }
  parsed.pathname = "/" + name;
  const original = process.env.DATABASE_URL;
  process.env.DATABASE_URL = parsed.href;
  t.after(async () => { if (original === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = original;
    try { await admin.query(`drop database ${name}`); } finally { await admin.end(); } });
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const client = new Client({ connectionString: parsed.href });
  await client.connect();
  try {
    await client.query(readFileSync("drizzle/0023_valuation_research_source_objects.sql", "utf8"));
    const migration = readFileSync("drizzle/0035_valuation_research_sec_attempts.sql", "utf8");
    await client.query(migration); await client.query(migration);
  } finally { await client.end(); }
  await verifyHostedSecAttemptAccess();
  const locked = await withHostedSecAttemptLock(async () => {
    assert.deepEqual(await withHostedSecAttemptLock(async () => true), { acquired: false });
    return "fixture";
  });
  assert.deepEqual(locked, { acquired: true, result: "fixture" });
  const start = await beginHostedSecAttempt(scope, [ids[1], ids[0]]);
  assert.deepEqual(start.issuerIds, ids.slice(0, 2));
  const invalid = new Client({ connectionString: parsed.href });
  await invalid.connect();
  try {
    const payload = Buffer.from("{}");
    await assert.rejects(invalid.query(`insert into valuation_research_sec_attempts
      (attempt_id,phase,parent_phase,series,quarter,entry_sha256,horizon,started_at,completed_at,status,payload_sha256,payload,source_sha256s)
      values ($1,'finished',null,$2,$3,$4,$5,$6,$6,'failed',$7,$8,$9)`,
    [start.attemptId, scope.series, scope.quarter, scope.entrySha256, scope.horizon, start.startedAt, sha256(payload), payload, []]));
  } finally { await invalid.end(); }
  const raw = Buffer.from('{"fixture":"SEC source"}');
  const observation = Buffer.from(encode({ quarter: "public-shadow-2026q4", horizon: 1, observedAt: start.startedAt,
    status: { "waiting-filing": 1, "source-unavailable": 1 }, issuers: [
      { issuerId: ids[0], status: "waiting-filing", targetAccessions: [], missingSecurities: ["ISIN:FIX"],
        evidence: [{ name: "CIK0000000001.json", sha256: sha256(raw) }] },
      { issuerId: ids[1], status: "source-unavailable", targetAccessions: [], missingSecurities: ["ISIN:OTHER"], evidence: [] },
    ] }));
  const result = { status: "no-new-comparable-public-filings" as const, securitiesRequested: 2, securitiesAdded: 0,
    issuerStatuses: { "waiting-filing": 1, "source-unavailable": 1 }, observationBytes: observation, sources: new Map([[sha256(raw), raw]]) };
  const missing = { ...result, sources: new Map<string, Buffer>() };
  await assert.rejects(finishHostedSecAttempt(start, missing), /source response set is incomplete/);
  const secret = JSON.parse(observation.toString("utf8"));
  secret.issuers[1].detail = "private exception text";
  await assert.rejects(finishHostedSecAttempt(start, { ...result, observationBytes: Buffer.from(encode(secret)) }), /omit arbitrary failure details/);
  const finish = await finishHostedSecAttempt(start, result);
  clock += 3600_000;
  assert.deepEqual(await finishHostedSecAttempt(start, result), finish);
  await assert.rejects(finishHostedSecAttempt(start, { ...result, status: "partial" }), /different immutable finish/);
  const saved = await loadHostedSecAttemptSources(start.attemptId);
  assert.deepEqual(saved?.observationBytes, observation);
  assert.deepEqual(saved?.sources.get(sha256(raw)), raw);
  const abandoned = await beginHostedSecAttempt(scope, [ids[2]]);
  const failed = await beginHostedSecAttempt({ ...scope, quarter: "2027q1" }, [ids[3]]);
  const failure = await finishHostedSecAttempt(failed, { status: "failed", securitiesRequested: 1, securitiesAdded: 0, issuerStatuses: {} });
  assert.equal(failure.observationSha256, null);
  const history = await listHostedSecAttempts();
  assert.equal(history.length, 3);
  assert.equal(history.find((row) => row.start.attemptId === abandoned.attemptId)?.finish, null);
  assert.equal(history.find((row) => row.start.attemptId === failed.attemptId)?.finish?.status, "failed");
  assert.deepEqual(orderDueSecIssuers(scope, ids, history.map((row) => row.start), clock,
    { minimumRetryMs: 0, maximumDailyAttempts: 1, maximumIssuers: 24 }), ids.slice(3, 27));
  assert.deepEqual(await loadHostedSecAttemptSources(failed.attemptId), { start: failed, finish: failure, observationBytes: null, sources: new Map() });
});
