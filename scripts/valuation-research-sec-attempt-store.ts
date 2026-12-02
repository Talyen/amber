import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { exchangeDate } from "../src/lib/market-price.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

export type SecAttemptScope = { series: "public" | "product"; quarter: string; entrySha256: string;
  decisionSha256: string; horizon: 1 | 3 | 5 };
export type SecAttemptStart = SecAttemptScope & { schemaVersion: 1; phase: "started"; attemptId: string; startedAt: string;
  issuerIds: string[] };
export type SecAttemptStatus = "checkpoint-appended" | "partial" | "no-new-comparable-public-filings" |
  "source-unavailable" | "failed" | "no-remaining-public-filing-targets";
export type SecAttemptFinish = Omit<SecAttemptStart, "phase"> & { phase: "finished"; completedAt: string; status: SecAttemptStatus;
  securitiesRequested: number; securitiesAdded: number; issuerStatuses: Record<string, number>;
  checkpointEvidenceSha256: string | null; observationSha256: string | null; sourceObjectSha256s: string[] };
type Result = { status: SecAttemptStatus; securitiesRequested: number; securitiesAdded: number; issuerStatuses: Record<string, number>;
  checkpointEvidenceSha256?: string; observationBytes?: Buffer; sources?: ReadonlyMap<string, Buffer> };
type EventRow = { payload: Buffer; payload_sha256: string; source_sha256s: string[] };
const digest = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const statuses: SecAttemptStatus[] = ["checkpoint-appended", "partial", "no-new-comparable-public-filings", "source-unavailable",
  "failed", "no-remaining-public-filing-targets"];
const issuerStatus = new Set(["observed", "waiting-filing", "no-new-comparable-fundamentals", "source-unavailable"]);
const maxRaw = 256 * 1024 * 1024;
function validScope(scope: SecAttemptScope) {
  assert.ok(scope.series === "public" || scope.series === "product");
  assert.match(scope.quarter, /^\d{4}q[1-4]$/);
  assert.ok(scope.quarter >= "2026q4");
  assert.match(scope.entrySha256, digest);
  assert.match(scope.decisionSha256, digest);
  assert.ok([1, 3, 5].includes(scope.horizon));
}
function timestamp(value: string) {
  const time = Date.parse(value);
  assert.ok(Number.isFinite(time) && new Date(time).toISOString() === value, "Invalid SEC attempt clock.");
  return time;
}
function validStart(start: SecAttemptStart) {
  validScope(start);
  assert.equal(start.schemaVersion, 1);
  assert.equal(start.phase, "started");
  assert.match(start.attemptId, uuid);
  assert.ok(timestamp(start.startedAt) <= Date.now(), "SEC attempt cannot start in the future.");
  assert.ok(Array.isArray(start.issuerIds) && start.issuerIds.length >= 1 && start.issuerIds.length <= 24 &&
    start.issuerIds.every((id) => /^\d{10}$/.test(id)) && new Set(start.issuerIds).size === start.issuerIds.length);
  assert.deepEqual(start.issuerIds, [...start.issuerIds].sort());
  assert.deepEqual(Object.keys(start).sort(), ["attemptId", "decisionSha256", "entrySha256", "horizon", "issuerIds", "phase", "quarter", "schemaVersion", "series", "startedAt"]);
}
function database(direct = false) {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for hosted SEC attempt storage.");
  const url = new URL(process.env.DATABASE_URL);
  if (direct && url.hostname.endsWith(".neon.tech")) url.hostname = url.hostname.replace(/-pooler(?=\.)/, "");
  return new Client({ connectionString: url.href, connectionTimeoutMillis: 20_000, query_timeout: 120_000 });
}
function decode<T>(row: EventRow): T {
  assert.ok(Buffer.isBuffer(row.payload) && row.payload.length <= 65536);
  assert.equal(sha256(row.payload), row.payload_sha256, "SEC attempt metadata failed integrity verification.");
  const value = JSON.parse(row.payload.toString("utf8")) as T;
  assert.equal(encode(value), row.payload.toString("utf8"));
  return value;
}

export async function verifyHostedSecAttemptAccess() {
  const connection = database();
  try {
    await connection.connect();
    const row = (await connection.query<{ attempt_read: boolean; attempt_insert: boolean; source_read: boolean; source_insert: boolean }>(`
      select has_table_privilege(current_user,to_regclass('public.valuation_research_sec_attempts'),'SELECT') as attempt_read,
        has_table_privilege(current_user,to_regclass('public.valuation_research_sec_attempts'),'INSERT') as attempt_insert,
        has_table_privilege(current_user,to_regclass('public.valuation_research_source_objects'),'SELECT') as source_read,
        has_table_privilege(current_user,to_regclass('public.valuation_research_source_objects'),'INSERT') as source_insert`)).rows[0];
    assert.ok(row?.attempt_read && row.attempt_insert && row.source_read && row.source_insert,
      "Hosted SEC attempt archive read/write access is unavailable.");
  } finally { await connection.end(); }
}

// Every hosted dispatcher must use this shared lock. Checkpoint publication
// remains protected by its own immutable parent/child compare-and-swap.
export async function withHostedSecAttemptLock<T>(callback: () => Promise<T>):
  Promise<{ acquired: false } | { acquired: true; result: T }> {
  const connection = database(true);
  let lost = false;
  connection.on("error", () => { lost = true; });
  try {
    await connection.connect();
    const key = "amber-hosted-sec-attempts";
    const lock = await connection.query<{ acquired: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired", [key]);
    if (!lock.rows[0]?.acquired) return { acquired: false };
    const result = await callback();
    if (lost) throw new Error("The hosted SEC attempt lock connection was lost.");
    const release = await connection.query<{ released: boolean }>("select pg_advisory_unlock(hashtextextended($1, 0)) as released", [key]);
    if (!release.rows[0]?.released) throw new Error("The hosted SEC attempt lock was lost before completion.");
    return { acquired: true, result };
  } finally { await connection.end(); }
}

export async function beginHostedSecAttempt(scope: SecAttemptScope, issuerIds: readonly string[]): Promise<SecAttemptStart> {
  validScope(scope);
  const start: SecAttemptStart = { schemaVersion: 1, phase: "started", attemptId: randomUUID(),
    series: scope.series, quarter: scope.quarter, entrySha256: scope.entrySha256, decisionSha256: scope.decisionSha256,
    horizon: scope.horizon, issuerIds: [...issuerIds].sort(), startedAt: new Date(Date.now()).toISOString() };
  validStart(start);
  const payload = Buffer.from(encode(start));
  const connection = database();
  try {
    await connection.connect();
    await connection.query(`insert into valuation_research_sec_attempts
      (attempt_id, phase, series, quarter, entry_sha256, horizon, started_at, status, payload_sha256, payload, source_sha256s)
      values ($1,'started',$2,$3,$4,$5,$6,'started',$7,$8,$9)`,
    [start.attemptId, start.series, start.quarter, start.entrySha256, start.horizon, start.startedAt, sha256(payload), payload, []]);
    return start;
  } finally { await connection.end(); }
}

function sourceClosure(start: SecAttemptStart, finishedAt: string, result: Result) {
  const bytes = result.observationBytes;
  if (!bytes) {
    assert.ok(["failed", "no-remaining-public-filing-targets"].includes(result.status),
      "SEC collection results require their original observation.");
    assert.ok(!result.sources?.size, "Sources need a pinned observation.");
    return { observation: null, objects: new Map<string, Buffer>() };
  }
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 16 * 1024 * 1024);
  const observation = JSON.parse(bytes.toString("utf8")) as {
    quarter: string; horizon: number; observedAt: string; status: Record<string, number>;
    issuers: { issuerId: string; status: string; evidence: { name: string; sha256: string }[]; detail?: unknown }[];
  };
  assert.deepEqual(Object.keys(observation).sort(), ["horizon", "issuers", "observedAt", "quarter", "status"],
    "SEC observation contains unexpected metadata.");
  assert.equal(observation.quarter, start.series === "public" ? `public-shadow-${start.quarter}` : start.quarter);
  assert.equal(observation.horizon, start.horizon);
  const observedAt = timestamp(observation.observedAt);
  assert.ok(observedAt >= timestamp(start.startedAt) && observedAt <= timestamp(finishedAt), "SEC source observation is outside the attempt clock.");
  assert.deepEqual(observation.status, result.issuerStatuses);
  assert.ok(Array.isArray(observation.issuers) && observation.issuers.length <= 24);
  const expected = new Set<string>();
  const foundStatuses = new Map<string, number>();
  const foundIssuers = new Set<string>();
  for (const issuer of observation.issuers) {
    assert.match(issuer.issuerId, /^\d{10}$/);
    assert.ok(issuerStatus.has(issuer.status) && issuer.detail === undefined && Array.isArray(issuer.evidence),
      "SEC observations must omit arbitrary failure details.");
    assert.deepEqual(Object.keys(issuer).sort(), ["evidence", "issuerId", "missingSecurities", "status", "targetAccessions"]);
    assert.ok(!foundIssuers.has(issuer.issuerId), "SEC observation repeats an issuer.");
    foundIssuers.add(issuer.issuerId);
    foundStatuses.set(issuer.status, (foundStatuses.get(issuer.status) ?? 0) + 1);
    for (const item of issuer.evidence) {
      assert.match(item.name, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}$/);
      assert.match(item.sha256, digest);
      expected.add(item.sha256);
    }
  }
  assert.deepEqual([...foundStatuses].sort(([a], [b]) => a.localeCompare(b)),
    Object.entries(result.issuerStatuses).sort(([a], [b]) => a.localeCompare(b)), "SEC issuer counts do not match the observation.");
  assert.deepEqual([...foundIssuers].sort(), start.issuerIds, "SEC observation does not cover the selected issuers.");
  assert.ok(expected.size <= 9999);
  const supplied = result.sources ?? new Map<string, Buffer>();
  assert.equal(supplied.size, expected.size, "SEC source response set is incomplete or contains extras.");
  const objects = new Map<string, Buffer>();
  objects.set(sha256(bytes), bytes);
  for (const hash of expected) {
    const original = supplied.get(hash);
    assert.ok(original && Buffer.isBuffer(original) && original.length > 0 && original.length <= maxRaw && sha256(original) === hash,
      "An original SEC response does not match its pinned digest.");
    objects.set(hash, original);
  }
  return { observation: sha256(bytes), objects };
}

export async function finishHostedSecAttempt(start: SecAttemptStart, result: Result): Promise<SecAttemptFinish> {
  validStart(start);
  assert.ok(statuses.includes(result.status));
  assert.ok(Number.isSafeInteger(result.securitiesRequested) && result.securitiesRequested >= 0 && result.securitiesRequested <= 100000 &&
    Number.isSafeInteger(result.securitiesAdded) && result.securitiesAdded >= 0 && result.securitiesAdded <= result.securitiesRequested);
  const counters = Object.entries(result.issuerStatuses).sort(([a], [b]) => a.localeCompare(b));
  assert.ok(counters.length <= issuerStatus.size && counters.every(([key, count]) => issuerStatus.has(key) &&
    Number.isSafeInteger(count) && count >= 0 && count <= 10000));
  if (result.checkpointEvidenceSha256) assert.match(result.checkpointEvidenceSha256, digest);
  if (result.status === "checkpoint-appended") assert.ok(result.checkpointEvidenceSha256);
  const completedAt = new Date(Date.now()).toISOString();
  assert.ok(timestamp(completedAt) >= timestamp(start.startedAt));
  const closure = sourceClosure(start, completedAt, result);
  const finish: SecAttemptFinish = { ...start, phase: "finished", completedAt, status: result.status,
    securitiesRequested: result.securitiesRequested, securitiesAdded: result.securitiesAdded, issuerStatuses: Object.fromEntries(counters),
    checkpointEvidenceSha256: result.checkpointEvidenceSha256 ?? null, observationSha256: closure.observation,
    sourceObjectSha256s: [...closure.objects.keys()].sort() };
  const payload = Buffer.from(encode(finish));
  assert.ok(payload.length <= 65536);
  const connection = database();
  try {
    await connection.connect();
    await connection.query("begin");
    const existing = (await connection.query<EventRow>(`select payload,payload_sha256,source_sha256s from valuation_research_sec_attempts
      where attempt_id=$1 and phase='started'`, [start.attemptId])).rows[0];
    assert.ok(existing && encode(decode<SecAttemptStart>(existing)) === encode(start), "SEC attempt start is missing or changed.");
    const previous = (await connection.query<EventRow>(`select payload,payload_sha256,source_sha256s from valuation_research_sec_attempts
      where attempt_id=$1 and phase='finished'`, [start.attemptId])).rows[0];
    if (previous) {
      const stored = decode<SecAttemptFinish>(previous);
      assert.deepEqual(previous.source_sha256s, stored.sourceObjectSha256s);
      sourceClosure(start, stored.completedAt, result);
      assert.deepEqual(stored, { ...finish, completedAt: stored.completedAt }, "SEC attempt already has a different immutable finish.");
      await connection.query("commit");
      return stored;
    }
    type ObjectRow = { source_sha256: string; gzip_sha256: string; gzip_base64: string };
    let batch: ObjectRow[] = [], size = 0;
    const flush = async () => {
      if (!batch.length) return;
      await connection.query(`insert into valuation_research_source_objects (source_sha256,gzip_sha256,gzip_base64)
        select source_sha256,gzip_sha256,gzip_base64 from jsonb_to_recordset($1::jsonb)
        as s(source_sha256 text,gzip_sha256 text,gzip_base64 text) on conflict do nothing`, [JSON.stringify(batch)]);
      const rows = (await connection.query<ObjectRow>(`select source_sha256,gzip_sha256,gzip_base64
        from valuation_research_source_objects where source_sha256 = any($1::text[])`, [batch.map((item) => item.source_sha256)])).rows;
      assert.equal(rows.length, batch.length);
      for (const row of rows) {
        const compressed = Buffer.from(row.gzip_base64, "base64");
        assert.equal(sha256(compressed), row.gzip_sha256);
        assert.ok(gunzipSync(compressed, { maxOutputLength: maxRaw }).equals(closure.objects.get(row.source_sha256)!),
          "SEC source object conflicts.");
      }
      batch = []; size = 0;
    };
    for (const [hash, raw] of closure.objects) {
      const compressed = gzipSync(raw);
      const item = { source_sha256: hash, gzip_sha256: sha256(compressed), gzip_base64: compressed.toString("base64") };
      const length = item.gzip_base64.length + 200;
      assert.ok(length <= 48 * 1024 * 1024, "SEC source exceeds archive transport capacity.");
      if (batch.length && size + length > 8 * 1024 * 1024) await flush();
      batch.push(item); size += length;
    }
    await flush();
    const saved = await connection.query(`insert into valuation_research_sec_attempts
      (attempt_id,phase,parent_phase,series,quarter,entry_sha256,horizon,started_at,completed_at,status,payload_sha256,payload,source_sha256s)
      select attempt_id,'finished','started',series,quarter,entry_sha256,horizon,started_at,$2,$3,$4,$5,$6
      from valuation_research_sec_attempts where attempt_id=$1 and phase='started'
      on conflict do nothing returning attempt_id`,
    [start.attemptId, completedAt, result.status, sha256(payload), payload, finish.sourceObjectSha256s]);
    if (!saved.rowCount) {
      const row = (await connection.query<EventRow>(`select payload,payload_sha256,source_sha256s from valuation_research_sec_attempts
        where attempt_id=$1 and phase='finished'`, [start.attemptId])).rows[0];
      assert.ok(row && row.payload.equals(payload) && sha256(row.payload) === row.payload_sha256 &&
        encode(row.source_sha256s) === encode(finish.sourceObjectSha256s), "SEC attempt already has a different immutable finish.");
    }
    await connection.query("commit");
    return finish;
  } catch (error) {
    await connection.query("rollback").catch(() => {});
    const code = (error as { code?: unknown })?.code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      throw new Error(`Could not store the private SEC attempt (SQLSTATE ${code}).`);
    }
    throw error;
  } finally { await connection.end(); }
}

export async function listHostedSecAttempts(): Promise<{ start: SecAttemptStart; finish: SecAttemptFinish | null }[]> {
  const connection = database();
  try {
    await connection.connect();
    const rows = (await connection.query<EventRow & { attempt_id: string; phase: "started" | "finished" }>(
      `select attempt_id,phase,payload,payload_sha256,source_sha256s from valuation_research_sec_attempts
       order by started_at,attempt_id,phase limit 20001`)).rows;
    assert.ok(rows.length <= 20000, "Too many SEC attempt events.");
    const events = new Map<string, { start?: SecAttemptStart; finish?: SecAttemptFinish }>();
    for (const row of rows) {
      const value = decode<SecAttemptStart | SecAttemptFinish>(row);
      assert.equal(row.attempt_id, value.attemptId);
      assert.equal(row.phase, value.phase);
      const pair = events.get(value.attemptId) ?? {};
      if (value.phase === "started") { validStart(value); pair.start = value; }
      else { assert.deepEqual(row.source_sha256s, value.sourceObjectSha256s); pair.finish = value; }
      events.set(value.attemptId, pair);
    }
    return [...events.values()].map(({ start, finish }) => {
      assert.ok(start, "SEC attempt finish is missing its start.");
      if (finish) {
        assert.deepEqual(start, { schemaVersion: finish.schemaVersion, phase: "started", attemptId: finish.attemptId,
          series: finish.series, quarter: finish.quarter, entrySha256: finish.entrySha256, decisionSha256: finish.decisionSha256,
          horizon: finish.horizon, issuerIds: finish.issuerIds, startedAt: finish.startedAt });
        assert.ok(timestamp(finish.completedAt) >= timestamp(start.startedAt));
      }
      return { start, finish: finish ?? null };
    });
  } finally { await connection.end(); }
}

export type SecAttemptTask = SecAttemptScope & { maturedAt: string };
const taskKey = (task: SecAttemptScope) => `${task.series}/${task.quarter}/${task.entrySha256}/${task.horizon}`;
// Inputs are already known to be unfinished; this function orders them only.
export function orderDueSecAttempts(tasks: readonly SecAttemptTask[], starts: readonly SecAttemptStart[], now: number,
  policy: { minimumRetryMs: number; maximumDailyAttempts: number }) {
  assert.ok(Number.isFinite(now) && Number.isSafeInteger(policy.minimumRetryMs) && policy.minimumRetryMs >= 0 &&
    Number.isInteger(policy.maximumDailyAttempts) && policy.maximumDailyAttempts >= 1 && policy.maximumDailyAttempts <= 24);
  const keys = new Set<string>();
  const history = new Map<string, number[]>();
  const decisions = new Map<string, string>();
  for (const start of starts) {
    validStart(start);
    const time = timestamp(start.startedAt);
    assert.ok(time <= now, "Attempt history is newer than the selection clock.");
    const key = taskKey(start), entries = history.get(key) ?? [];
    const bound = decisions.get(key);
    assert.ok(!bound || bound === start.decisionSha256, "SEC attempt history changes the decision freeze.");
    decisions.set(key, start.decisionSha256);
    entries.push(time); history.set(key, entries);
  }
  const today = exchangeDate(now);
  const due = [];
  for (const task of tasks) {
    validScope(task);
    const key = taskKey(task);
    assert.ok(!keys.has(key), "Duplicate SEC task.");
    assert.ok(!decisions.has(key) || decisions.get(key) === task.decisionSha256, "SEC task changes the decision freeze.");
    keys.add(key);
    const matured = timestamp(task.maturedAt);
    if (matured > now) continue;
    const attempts = history.get(key) ?? [];
    const last = attempts.length ? Math.max(...attempts) : 0;
    if (last && now - last < policy.minimumRetryMs || attempts.filter((time) => exchangeDate(time) === today).length >= policy.maximumDailyAttempts) continue;
    due.push({ task, last, matured, key });
  }
  return due.sort((a, b) => a.last - b.last || a.matured - b.matured || a.key.localeCompare(b.key)).map(({ task }) => task);
}

// Issuers must already be selected from the verified unfinished frozen roster.
export function orderDueSecIssuers(scope: SecAttemptScope, issuerIds: readonly string[], starts: readonly SecAttemptStart[], now: number,
  policy: { minimumRetryMs: number; maximumDailyAttempts: number; maximumIssuers: number }) {
  validScope(scope);
  assert.ok(Number.isFinite(now) && Number.isSafeInteger(policy.minimumRetryMs) && policy.minimumRetryMs >= 0 &&
    Number.isInteger(policy.maximumDailyAttempts) && policy.maximumDailyAttempts >= 1 && policy.maximumDailyAttempts <= 24 &&
    Number.isInteger(policy.maximumIssuers) && policy.maximumIssuers >= 1 && policy.maximumIssuers <= 24);
  assert.ok(issuerIds.every((id) => /^\d{10}$/.test(id)) && new Set(issuerIds).size === issuerIds.length,
    "Issuer candidates must be distinct ten-digit CIKs.");
  const history = new Map<string, number[]>();
  for (const start of starts) {
    validStart(start);
    if (taskKey(start) !== taskKey(scope)) continue;
    assert.equal(start.decisionSha256, scope.decisionSha256, "An issuer attempt has a different decision freeze.");
    const time = timestamp(start.startedAt);
    assert.ok(time <= now, "Attempt history is newer than the selection clock.");
    for (const id of start.issuerIds) {
      const seen = history.get(id) ?? [];
      seen.push(time); history.set(id, seen);
    }
  }
  const today = exchangeDate(now);
  const due = issuerIds.flatMap((id) => {
    const seen = history.get(id) ?? [];
    const last = seen.length ? Math.max(...seen) : 0;
    if (last && now - last < policy.minimumRetryMs || seen.filter((time) => exchangeDate(time) === today).length >= policy.maximumDailyAttempts) return [];
    return [{ id, last }];
  });
  return due.sort((a, b) => a.last - b.last || a.id.localeCompare(b.id)).slice(0, policy.maximumIssuers).map(({ id }) => id);
}

export async function loadHostedSecAttemptSources(attemptId: string) {
  assert.match(attemptId, uuid);
  const connection = database();
  try {
    await connection.connect();
    const rows = (await connection.query<EventRow & { phase: "started" | "finished" }>(`select phase,payload,payload_sha256,source_sha256s
      from valuation_research_sec_attempts where attempt_id=$1`, [attemptId])).rows;
    const first = rows.find((row) => row.phase === "started"), last = rows.find((row) => row.phase === "finished");
    if (!first || !last) return null;
    const start = decode<SecAttemptStart>(first), finish = decode<SecAttemptFinish>(last);
    validStart(start);
    assert.equal(start.attemptId, attemptId);
    assert.equal(finish.attemptId, attemptId);
    assert.deepEqual(last.source_sha256s, finish.sourceObjectSha256s);
    assert.ok(finish.sourceObjectSha256s.length <= 10000 &&
      new Set(finish.sourceObjectSha256s).size === finish.sourceObjectSha256s.length);
    const sizes = (await connection.query<{ source_sha256: string; size: number }>(`select source_sha256,octet_length(gzip_base64)::int as size
      from valuation_research_source_objects where source_sha256=any($1::text[])`, [finish.sourceObjectSha256s])).rows;
    assert.equal(sizes.length, finish.sourceObjectSha256s.length, "An SEC attempt source is missing.");
    const objects = new Map<string, Buffer>();
    let batch: string[] = [], size = 0;
    const load = async () => {
      if (!batch.length) return;
      const sources = (await connection.query<{ source_sha256: string; gzip_sha256: string; gzip_base64: string }>(
        `select source_sha256,gzip_sha256,gzip_base64 from valuation_research_source_objects where source_sha256=any($1::text[])`, [batch])).rows;
      assert.equal(sources.length, batch.length, "An SEC attempt source disappeared.");
      for (const source of sources) {
        const compressed = Buffer.from(source.gzip_base64, "base64");
        assert.equal(sha256(compressed), source.gzip_sha256);
        const raw = gunzipSync(compressed, { maxOutputLength: maxRaw });
        assert.equal(sha256(raw), source.source_sha256);
        objects.set(source.source_sha256, raw);
      }
      batch = []; size = 0;
    };
    for (const item of sizes) {
      assert.match(item.source_sha256, digest);
      assert.ok(item.size <= 48 * 1024 * 1024);
      if (batch.length && size + item.size > 8 * 1024 * 1024) await load();
      batch.push(item.source_sha256); size += item.size;
    }
    await load();
    const observationBytes = finish.observationSha256 ? objects.get(finish.observationSha256) : undefined;
    if (finish.observationSha256) assert.ok(observationBytes, "The SEC observation is missing.");
    const wanted = observationBytes ? JSON.parse(observationBytes.toString("utf8")) as { issuers: { evidence: { sha256: string }[] }[] } : null;
    const sources = new Map<string, Buffer>();
    for (const issuer of wanted?.issuers ?? []) for (const pin of issuer.evidence) {
      const raw = objects.get(pin.sha256);
      assert.ok(raw, "An SEC original response is missing.");
      sources.set(pin.sha256, raw);
    }
    const result: Result = { status: finish.status, securitiesRequested: finish.securitiesRequested, securitiesAdded: finish.securitiesAdded,
      issuerStatuses: finish.issuerStatuses, ...(finish.checkpointEvidenceSha256 ? { checkpointEvidenceSha256: finish.checkpointEvidenceSha256 } : {}),
      ...(observationBytes ? { observationBytes, sources } : {}) };
    const closure = sourceClosure(start, finish.completedAt, result);
    assert.equal(closure.observation, finish.observationSha256);
    assert.deepEqual([...closure.objects.keys()].sort(), finish.sourceObjectSha256s);
    return { start, finish, observationBytes: observationBytes ?? null, sources };
  } finally { await connection.end(); }
}
