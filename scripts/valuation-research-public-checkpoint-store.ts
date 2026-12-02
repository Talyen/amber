import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import type { CheckpointEvidence, CheckpointReceipt, TargetFiles } from "./valuation-research-checkpoint.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { readProspectiveCalendar, type ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";

// The full formation remains owned by the independently verified caller.
type Formation = { quarter: ProspectiveQuarter; decisionManifestSha256: string; entrySha256: string };
type Schedule = { calendar: ResearchCalendar; calendarBytes: Buffer; calendarSha256: string };
type Horizon = 1 | 3 | 5 | 7;
export type PublicCheckpointReplayInput<F extends Formation> = F & {
  calendar: ResearchCalendar; evidence: CheckpointEvidence; directory: string; now: number;
  prior?: CheckpointReceipt; retainRaw: (bytes: Buffer) => string; findRetainedRaw: (hash: string) => Buffer;
};
export type PublicCheckpointReplay<F extends Formation> = (input: PublicCheckpointReplayInput<F>) => unknown;
type Row = { evidence_sha256: string; parent_sha256: string | null; payload_sha256: string;
  payload: Buffer; source_sha256s: string[] };
const digest = /^[a-f0-9]{64}$/;
const maxObject = 256 * 1024 * 1024;
function scope(quarter: string, entry: string, horizon: number) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.match(entry, digest);
  assert.ok([1, 3, 5, 7].includes(horizon));
}
function client() {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for hosted checkpoint storage.");
  return new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000, query_timeout: 120_000 });
}
function readObject(root: string, hash: string) {
  assert.match(hash, digest);
  const path = join(root, "checkpoints", "objects", hash);
  const bytes = existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(path + ".gz"), { maxOutputLength: maxObject });
  assert.ok(bytes.length <= maxObject && sha256(bytes) === hash, "Checkpoint object failed its digest check.");
  return bytes;
}
function attachmentPins(actuals: TargetFiles) {
  const original = actuals.originalSecResponses;
  return [...actuals.filings, actuals.companyFacts, ...(actuals.supportingFiles ?? []),
    ...(original?.observedAt ? [...original.filings, original.companyFacts] : [])];
}
function verifyChain(receipts: CheckpointReceipt[]) {
  const records = new Map(receipts.map((item) => [item.evidenceSha256, item]));
  assert.equal(records.size, receipts.length, "Duplicate public checkpoint evidence.");
  const roots = receipts.filter((item) => !item.supersedes);
  assert.equal(roots.length, 1, "Public checkpoint chain must have one root.");
  const children = new Map<string, CheckpointReceipt>();
  for (const item of receipts) {
    const previous = item.supersedes;
    if (!previous) continue;
    const prior = records.get(previous.sha256);
    assert.ok(prior && previous.reason?.trim() && !children.has(previous.sha256) &&
      prior.result.horizon === item.result.horizon && prior.entrySha256 === item.entrySha256 &&
      Date.parse(prior.result.observedAt) <= Date.parse(item.result.observedAt) &&
      Date.parse(prior.recordedAt) <= Date.parse(item.recordedAt), "Invalid public checkpoint successor.");
    children.set(previous.sha256, item);
  }
  let head = roots[0], visited = 1;
  while (children.has(head.evidenceSha256)) { head = children.get(head.evidenceSha256)!; visited++; }
  assert.equal(visited, receipts.length, "Public checkpoint chain is disconnected.");
}
function objectsFor(receipt: CheckpointReceipt, entry: Buffer, get: (hash: string) => Buffer) {
  assert.equal(sha256(entry), receipt.entrySha256);
  const evidenceBytes = get(receipt.evidenceSha256);
  const evidence = JSON.parse(evidenceBytes.toString("utf8")) as CheckpointEvidence;
  for (const row of evidence.rows) {
    const observedAt = row.actuals?.originalSecResponses?.observedAt;
    if (observedAt !== undefined) assert.ok(Number.isFinite(Date.parse(observedAt)) &&
      Date.parse(observedAt) <= Date.parse(evidence.observedAt),
    "An original SEC response cannot postdate its checkpoint evidence.");
  }
  const pins = [receipt.evidenceSha256, receipt.calendarSha256, receipt.entrySha256,
    ...(receipt.sourceObjectSha256s ?? []), ...(receipt.secSourceObjects ?? []),
    ...(evidence.sources.fundamentals?.supportingFiles ?? []).map((item) => item.sha256),
    ...(evidence.sources.wealth?.supportingFiles ?? []).map((item) => item.sha256),
    ...(evidence.benchmarkInputs ?? []).map((item) => item.sha256),
    ...evidence.rows.flatMap((row) => row.actuals ? attachmentPins(row.actuals).map((item) => item.sha256) : [])];
  const observationHash = evidence.secCollection?.observationSha256;
  if (evidence.secCollection) {
    assert.ok(Number.isFinite(Date.parse(evidence.secCollection.observedAt)) &&
      Date.parse(evidence.secCollection.observedAt) <= Date.parse(evidence.observedAt),
    "An SEC source observation cannot postdate its checkpoint evidence.");
  }
  if (observationHash) {
    const observation = JSON.parse(get(observationHash).toString("utf8")) as {
      quarter: string; horizon: number; observedAt: string; issuers: { evidence: { sha256: string }[] }[];
    };
    assert.equal(observation.quarter, evidence.quarter);
    assert.equal(observation.horizon, evidence.horizon);
    assert.equal(observation.observedAt, evidence.secCollection?.observedAt);
    assert.ok(Array.isArray(observation.issuers));
    pins.push(observationHash, ...observation.issuers.flatMap((issuer) => issuer.evidence.map((item) => item.sha256)));
  }
  const unique = [...new Set(pins)].sort();
  for (const hash of unique) {
    assert.match(hash, digest);
    const bytes = hash === receipt.entrySha256 ? entry : get(hash);
    assert.equal(sha256(bytes), hash);
  }
  return { evidence, pins: unique };
}
function validate<F extends Formation>(receipt: CheckpointReceipt, quarter: string, entry: Buffer, formation: F, schedule: Schedule,
  prior: CheckpointReceipt | undefined, get: (hash: string) => Buffer, replay?: PublicCheckpointReplay<F>) {
  scope(quarter, receipt.entrySha256, receipt.result.horizon);
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.quarter, `public-shadow-${quarter}`);
  assert.equal(formation.quarter.id, receipt.quarter);
  assert.equal(receipt.entrySha256, formation.entrySha256);
  assert.equal(receipt.decisionManifestSha256, formation.decisionManifestSha256);
  assert.equal(receipt.calendarSha256, schedule.calendarSha256);
  assert.equal(sha256(schedule.calendarBytes), schedule.calendarSha256);
  assert.deepEqual(get(receipt.calendarSha256), schedule.calendarBytes);
  const { evidence, pins } = objectsFor(receipt, entry, get);
  assert.equal(evidence.horizon, receipt.result.horizon);
  assert.equal(evidence.schemaVersion, 1);
  assert.equal(evidence.observedAt, receipt.result.observedAt);
  assert.equal(evidence.quarter, receipt.quarter);
  assert.equal(evidence.entrySha256, receipt.entrySha256);
  assert.equal(evidence.decisionManifestSha256, receipt.decisionManifestSha256);
  assert.deepEqual(receipt.supersedes, evidence.supersedes);
  assert.equal(receipt.supersedes?.sha256, prior?.evidenceSha256);
  const now = Date.parse(receipt.recordedAt);
  assert.ok(Number.isFinite(now) && now <= Date.now());
  const horizon = receipt.result.horizon;
  const decisionClose = schedule.calendar.anniversaryClose(formation.quarter.decision.date, horizon);
  const executionClose = horizon === 1 ? null : schedule.calendar.anniversaryClose(formation.quarter.entry.date, horizon);
  assert.deepEqual(receipt.result.dates, { decision: decisionClose, execution: executionClose });
  const observed = Date.parse(evidence.observedAt);
  assert.ok(Number.isFinite(observed) && observed >= Date.parse((executionClose ?? decisionClose).closeAt) && observed <= now,
    "Public checkpoint evidence is outside its registered clock.");
  if (replay) {
    const result = replay({ ...formation, calendar: schedule.calendar, evidence, directory: "",
      now, prior, retainRaw: sha256, findRetainedRaw: get });
    assert.equal(encode(result), encode(receipt.result), "Stored public checkpoint does not replay.");
  }
  return pins;
}
function originalSchedule(receipt: CheckpointReceipt, schedule: Schedule, get: (hash: string) => Buffer): Schedule {
  if (receipt.calendarSha256 === schedule.calendarSha256) return schedule;
  const calendarBytes = Buffer.from(get(receipt.calendarSha256));
  const calendar = readProspectiveCalendar(JSON.parse(calendarBytes.toString("utf8")));
  const from = calendar.from > schedule.calendar.from ? calendar.from : schedule.calendar.from;
  const through = calendar.through < schedule.calendar.through ? calendar.through : schedule.calendar.through;
  assert.ok(from <= through, "Archived checkpoint calendar does not overlap the registered calendar.");
  assert.deepEqual(calendar.sessionsBetween(from, through), schedule.calendar.sessionsBetween(from, through),
    "Archived checkpoint calendar changes registered exchange sessions.");
  return { calendar, calendarBytes, calendarSha256: sha256(calendarBytes) };
}
function writeOnce(path: string, bytes: Buffer) {
  if (existsSync(path)) { assert.deepEqual(readFileSync(path), bytes, "Conflicting checkpoint evidence."); return; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(dirname(path), ".checkpoint-"));
  try {
    const staged = join(temp, "item");
    writeFileSync(staged, bytes, { flag: "wx", mode: 0o600 });
    try { linkSync(staged, path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      assert.deepEqual(readFileSync(path), bytes, "Conflicting checkpoint evidence.");
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export async function listHostedPublicCheckpointSeries(quarter: string) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  const connection = client();
  try {
    await connection.connect();
    const rows = (await connection.query<{ entry_sha256: string; horizon: Horizon; evidence_sha256: string }>(
      `select c.entry_sha256,c.horizon,c.evidence_sha256 from valuation_research_public_checkpoints c
      where c.quarter=$1 and not exists (select 1 from valuation_research_public_checkpoints child
        where child.quarter=c.quarter and child.entry_sha256=c.entry_sha256 and child.horizon=c.horizon
          and child.parent_sha256=c.evidence_sha256) order by c.entry_sha256,c.horizon limit 10001`, [quarter])).rows;
    assert.ok(rows.length <= 10000, "Too many public checkpoint series.");
    return rows.map((row) => {
      scope(quarter, row.entry_sha256, row.horizon);
      assert.match(row.evidence_sha256, digest);
      return { entrySha256: row.entry_sha256, horizon: row.horizon, evidenceSha256: row.evidence_sha256 };
    });
  } finally { await connection.end(); }
}

// The returned bytes are content-address verified, then the caller must use
// loadFormation to verify the entry against the independently restored capture.
export async function loadHostedPublicCheckpointEntry(quarter: string, entryHash: string) {
  scope(quarter, entryHash, 1);
  const connection = client();
  try {
    await connection.connect();
    const row = (await connection.query<{ gzip_sha256: string; gzip_base64: string }>(`select o.gzip_sha256,o.gzip_base64
      from valuation_research_source_objects o where o.source_sha256=$2 and exists
      (select 1 from valuation_research_public_checkpoints c where c.quarter=$1 and c.entry_sha256=$2)`,
    [quarter, entryHash])).rows[0];
    if (!row) return null;
    const compressed = Buffer.from(row.gzip_base64, "base64");
    assert.equal(sha256(compressed), row.gzip_sha256);
    const bytes = gunzipSync(compressed, { maxOutputLength: maxObject });
    assert.equal(sha256(bytes), entryHash);
    return bytes;
  } finally { await connection.end(); }
}

// The caller obtains formation with loadFormation from the independently restored capture.
export async function saveHostedPublicCheckpoint<F extends Formation>(quarter: string, archive: string, entryHash: string, horizon: Horizon,
  formation: F, schedule: Schedule, evidenceHash: string, replay: PublicCheckpointReplay<F>) {
  scope(quarter, entryHash, horizon);
  assert.match(evidenceHash, digest);
  const folder = join(archive, "checkpoints", entryHash, String(horizon));
  const receipts = readdirSync(folder).filter((name) => /^after-(?:root|[a-f0-9]{64})\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as CheckpointReceipt);
  verifyChain(receipts);
  const receipt = receipts.find((item) => item.evidenceSha256 === evidenceHash);
  assert.ok(receipt && receipt.entrySha256 === entryHash && receipt.result.horizon === horizon);
  const parent = receipt.supersedes && receipts.find((item) => item.evidenceSha256 === receipt.supersedes?.sha256);
  const bytes = readFileSync(join(folder, `after-${receipt.supersedes?.sha256 ?? "root"}.json`));
  assert.equal(bytes.toString("utf8"), encode(receipt));
  const entry = readFileSync(join(archive, "entry", "reconciled", entryHash + ".json"));
  const get = (hash: string) => hash === entryHash ? entry : readObject(archive, hash);
  assert.equal(typeof replay, "function", "Checkpoint publishing requires scorer replay.");
  const pins = validate(receipt, quarter, entry, formation, originalSchedule(receipt, schedule, get), parent, get, replay);
  const connection = client();
  try {
    await connection.connect();
    await connection.query("begin");
    if (parent) {
      const storedParent = (await connection.query<{ payload: Buffer }>(`select payload from valuation_research_public_checkpoints
        where quarter=$1 and entry_sha256=$2 and horizon=$3 and evidence_sha256=$4`,
      [quarter, entryHash, horizon, parent.evidenceSha256])).rows[0];
      assert.ok(storedParent && storedParent.payload.equals(Buffer.from(encode(parent))),
        "The verified parent checkpoint is missing or changed in the hosted archive.");
    }
    type ObjectRow = { source_sha256: string; gzip_sha256: string; gzip_base64: string };
    let batch: ObjectRow[] = [], batchSize = 0;
    const flush = async () => {
      if (!batch.length) return;
      await connection.query(`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
        select source_sha256, gzip_sha256, gzip_base64 from jsonb_to_recordset($1::jsonb)
        as src(source_sha256 text, gzip_sha256 text, gzip_base64 text) on conflict do nothing`, [JSON.stringify(batch)]);
      const stored = (await connection.query<ObjectRow>(`select source_sha256,gzip_sha256,gzip_base64
        from valuation_research_source_objects where source_sha256 = any($1::text[])`, [batch.map((item) => item.source_sha256)])).rows;
      assert.equal(stored.length, batch.length, "A retained checkpoint object disappeared.");
      for (const old of stored) {
        const compressed = Buffer.from(old.gzip_base64, "base64");
        assert.equal(sha256(compressed), old.gzip_sha256);
        assert.deepEqual(gunzipSync(compressed, { maxOutputLength: maxObject }), get(old.source_sha256),
          "Retained checkpoint object conflicts.");
      }
      batch = []; batchSize = 0;
    };
    for (const pin of pins) {
      const compressed = gzipSync(get(pin));
      const row = { source_sha256: pin, gzip_sha256: sha256(compressed), gzip_base64: compressed.toString("base64") };
      const size = row.gzip_base64.length + 200;
      assert.ok(size <= 48 * 1024 * 1024, "A checkpoint source exceeds archive transport capacity.");
      if (batch.length && batchSize + size > 8 * 1024 * 1024) await flush();
      batch.push(row); batchSize += size;
    }
    await flush();
    const parentHash = receipt.supersedes?.sha256 ?? null;
    const result = await connection.query(`insert into valuation_research_public_checkpoints
      (quarter, entry_sha256, horizon, evidence_sha256, parent_sha256, payload_sha256, payload, source_sha256s)
      values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing returning evidence_sha256`,
    [quarter, entryHash, horizon, evidenceHash, parentHash, sha256(bytes), bytes, pins]);
    if (!result.rowCount) {
      const old = (await connection.query<{ payload: Buffer; source_sha256s: string[] }>(`select payload, source_sha256s
        from valuation_research_public_checkpoints where quarter=$1 and entry_sha256=$2 and horizon=$3 and evidence_sha256=$4`,
      [quarter, entryHash, horizon, evidenceHash])).rows[0];
      assert.ok(old && old.payload.equals(bytes) && encode(old.source_sha256s) === encode(pins),
        "Public checkpoint conflicts with its immutable chain.");
    }
    await connection.query("commit");
    return { status: result.rowCount ? "stored" as const : "already-stored" as const, evidenceSha256: evidenceHash, objects: pins.length };
  } catch (error) {
    await connection.query("rollback").catch(() => {});
    throw error;
  } finally { await connection.end(); }
}

export async function restoreHostedPublicCheckpoints<F extends Formation>(quarter: string, archive: string, entryHash: string, horizon: Horizon,
  formation: F, schedule: Schedule, replay?: PublicCheckpointReplay<F>) {
  scope(quarter, entryHash, horizon);
  const connection = client();
  try {
    await connection.connect();
    const rows = (await connection.query<Row>(`select evidence_sha256,parent_sha256,payload_sha256,payload,source_sha256s
      from valuation_research_public_checkpoints where quarter=$1 and entry_sha256=$2 and horizon=$3`,
    [quarter, entryHash, horizon])).rows;
    if (!rows.length) return { status: "missing" as const, quarter, entryHash, horizon };
    assert.ok(rows.length <= 1000);
    const byParent = new Map(rows.map((row) => [row.parent_sha256, row]));
    assert.equal(byParent.size, rows.length, "Public checkpoint chain forks.");
    const ordered = [];
    let parent: string | null = null;
    while (byParent.has(parent)) {
      const row: Row = byParent.get(parent)!;
      byParent.delete(parent);
      ordered.push(row);
      parent = row.evidence_sha256;
    }
    assert.equal(byParent.size, 0, "Public checkpoint chain is incomplete.");
    const allPins = [...new Set(ordered.flatMap((row) => row.source_sha256s))];
    assert.ok(allPins.length <= 100_000, "Too many public checkpoint source objects.");
    const objects = new Map<string, Buffer>();
    for (const pin of allPins) assert.match(pin, digest);
    const sizes = (await connection.query<{ source_sha256: string; size: number }>(
      "select source_sha256,octet_length(gzip_base64)::int as size from valuation_research_source_objects where source_sha256=any($1::text[])",
    [allPins])).rows;
    assert.equal(sizes.length, allPins.length, "A public checkpoint source object is missing.");
    let batch: string[] = [], batchSize = 0;
    const load = async () => {
      if (!batch.length) return;
      const stored = (await connection.query<{ source_sha256: string; gzip_sha256: string; gzip_base64: string }>(
        "select source_sha256,gzip_sha256,gzip_base64 from valuation_research_source_objects where source_sha256=any($1::text[])", [batch])).rows;
      assert.equal(stored.length, batch.length, "A public checkpoint source object disappeared.");
      for (const row of stored) {
        const compressed = Buffer.from(row.gzip_base64, "base64");
        assert.equal(sha256(compressed), row.gzip_sha256);
        const raw = gunzipSync(compressed, { maxOutputLength: maxObject });
        assert.equal(sha256(raw), row.source_sha256);
        objects.set(row.source_sha256, raw);
      }
      batch = []; batchSize = 0;
    };
    for (const row of sizes) {
      assert.ok(row.size <= 48 * 1024 * 1024, "A checkpoint source exceeds archive transport capacity.");
      if (batch.length && batchSize + row.size > 8 * 1024 * 1024) await load();
      batch.push(row.source_sha256); batchSize += row.size;
    }
    await load();
    const get = (hash: string) => { const bytes = objects.get(hash); assert.ok(bytes, "Missing checkpoint source."); return bytes; };
    const entry = get(entryHash);
    const receipts: CheckpointReceipt[] = [];
    for (const row of ordered) {
      assert.equal(sha256(row.payload), row.payload_sha256);
      const receipt = JSON.parse(row.payload.toString("utf8")) as CheckpointReceipt;
      assert.equal(row.payload.toString("utf8"), encode(receipt));
      assert.equal(receipt.evidenceSha256, row.evidence_sha256);
      assert.equal(receipt.supersedes?.sha256 ?? null, row.parent_sha256);
      const pins = validate(receipt, quarter, entry, formation, originalSchedule(receipt, schedule, get), receipts.at(-1), get, replay);
      assert.deepEqual(pins, row.source_sha256s);
      receipts.push(receipt);
    }
    verifyChain(receipts);
    const files = [...objects].flatMap(([hash, bytes]) => hash === entryHash ? [] :
      [{ path: join(archive, "checkpoints", "objects", hash), bytes }]);
    files.push({ path: join(archive, "entry", "reconciled", entryHash + ".json"), bytes: entry });
    files.push(...ordered.map((row) => ({ path: join(archive, "checkpoints", entryHash, String(horizon),
      `after-${row.parent_sha256 ?? "root"}.json`), bytes: row.payload })));
    for (const { path, bytes } of files) {
      if (existsSync(path)) assert.deepEqual(readFileSync(path), bytes, "Conflicting checkpoint evidence.");
      else if (path.includes("/checkpoints/objects/") && existsSync(path + ".gz")) {
        assert.deepEqual(gunzipSync(readFileSync(path + ".gz"), { maxOutputLength: maxObject }), bytes, "Conflicting checkpoint evidence.");
      }
    }
    for (const { path, bytes } of files) writeOnce(path, bytes);
    return { status: "restored" as const, quarter, entryHash, horizon, revisions: receipts.length, evidenceSha256: parent };
  } finally { await connection.end(); }
}
