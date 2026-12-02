import { neon } from "@neondatabase/serverless";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

export type CheckpointStage = `checkpoint-${1 | 3 | 5 | 7}-${string}`;
export type PreparationStage = "prepared" | "prepared-close";
export type ArchiveStage = PreparationStage | "decision" | "entry" | "review" | "monitor" | CheckpointStage;
export type ArchiveFolders = { store: string; ledger: string };
type PackedFile = { path: string; sha256: string; payload: string };
type Archive = { schemaVersion: 1; quarter: string; stage: ArchiveStage; files: PackedFile[] };
export type WriteOnce = (path: string, bytes: Buffer, sameBytesAllowed: true) => void;

const decision = ["manifest.json", "forecasts.jsonl", "portfolios.json"];
export const isCheckpointStage = (stage: string): stage is CheckpointStage => /^checkpoint-[1357]-[a-f0-9]{64}$/.test(stage);
export const isPreparationStage = (stage: ArchiveStage): stage is PreparationStage =>
  stage === "prepared" || stage === "prepared-close";

function stagePaths(quarter: string, stage: ArchiveStage) {
  if (!/^\d{4}q[1-4]$/.test(quarter)) throw new Error("Invalid research archive quarter.");
  if (stage === "prepared") return [`prepared/${quarter}.json`];
  if (stage === "prepared-close") return [`prepared/${quarter}-close.json`];
  if (isCheckpointStage(stage)) return [`ledger/${quarter}/checkpoints/${stage}.json`];
  if (!["decision", "entry", "review", "monitor"].includes(stage)) throw new Error("Invalid research archive stage.");
  return (stage === "decision" ? decision : [`${stage}.json`]).map((name) => `ledger/${quarter}/${name}`);
}

function filePath(folders: ArchiveFolders, path: string, allowed: string[]) {
  if (/^objects\/[a-f0-9]{64}$/.test(path)) return resolve(folders.store, path);
  if (!allowed.includes(path)) throw new Error(`Unexpected valuation archive path: ${path}.`);
  return path.startsWith("ledger/") ? resolve(folders.ledger, path.slice("ledger/".length)) : resolve(folders.store, path);
}

function evidenceDigests(stage: ArchiveStage, manifest: Record<string, unknown>) {
  const modelDigest = (key: string) => (manifest[key] as { sha256?: string } | null)?.sha256;
  const references = isPreparationStage(stage)
    ? [manifest.inputsSha256, modelDigest("legacy"), modelDigest("incumbent"), modelDigest("checkout")]
    : stage === "decision"
      ? [manifest.quotesSha256, manifest.modelInputsSha256, manifest.preparedSha256]
      : stage === "entry" ? [manifest.quoteEvidenceSha256]
        : isCheckpointStage(stage) ? [manifest.evidenceSha256, ...(Array.isArray(manifest.secSourceObjects) ? manifest.secSourceObjects : [])] : [];
  if (stage === "entry" && manifest.unfilledEvidenceSha256 !== null) references.push(manifest.unfilledEvidenceSha256);
  if (manifest.calendarObjectSha256 !== undefined) {
    if (manifest.calendarObjectSha256 !== manifest.calendarSha256) {
      throw new Error("The archived exchange calendar does not match the recorded calendar digest.");
    }
    references.push(manifest.calendarObjectSha256);
  }
  if (isCheckpointStage(stage) && manifest.scorerObjectSha256 !== undefined) references.push(manifest.scorerObjectSha256);
  if (references.some((digest) => typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
    throw new Error("The valuation archive has invalid evidence references.");
  }
  return [...new Set(references as string[])];
}

export function packResearchArchive(folders: ArchiveFolders, quarter: string, stage: ArchiveStage) {
  const allowed = stagePaths(quarter, stage);
  const primary = readFileSync(filePath(folders, allowed[0], allowed));
  const references = evidenceDigests(stage, JSON.parse(primary.toString("utf8")));
  const files = [...allowed, ...references.map((digest) => `objects/${digest}`)].map((path): PackedFile => {
    const bytes = readFileSync(filePath(folders, path, allowed));
    const digest = sha256(bytes);
    if (path.startsWith("objects/") && digest !== path.slice("objects/".length)) {
      throw new Error(`The referenced local object has changed: ${path}.`);
    }
    return { path, sha256: digest, payload: bytes.toString("base64") };
  });
  return gzipSync(encode({ schemaVersion: 1, quarter, stage, files }), { level: 9 });
}

export function unpackResearchArchive(folders: ArchiveFolders, quarter: string, stage: ArchiveStage,
  bytes: Buffer, expected: string, writeOnce: WriteOnce) {
  if (sha256(bytes) !== expected) throw new Error("The persisted valuation archive digest has changed.");
  const archive = JSON.parse(gunzipSync(bytes).toString("utf8")) as Archive;
  if (archive.schemaVersion !== 1 || archive.quarter !== quarter || archive.stage !== stage || !Array.isArray(archive.files)) {
    throw new Error("The research archive belongs to a different quarter or stage.");
  }
  const allowed = stagePaths(quarter, stage);
  const found = new Map(archive.files.map((entry) => [entry.path, entry]));
  const header = found.get(allowed[0]);
  if (!header) throw new Error("The persisted research archive is missing its stage manifest.");
  const references = evidenceDigests(stage, JSON.parse(Buffer.from(header.payload, "base64").toString("utf8")));
  const required = [...allowed, ...references.map((digest) => `objects/${digest}`)];
  if (required.length !== found.size || found.size !== archive.files.length || required.some((path) => !found.has(path))) {
    throw new Error("The persisted research archive has incomplete or duplicated evidence.");
  }
  const verified = archive.files.map((entry) => {
    const content = Buffer.from(entry.payload, "base64");
    if (sha256(content) !== entry.sha256 ||
        entry.path.startsWith("objects/") && entry.path.slice("objects/".length) !== entry.sha256) {
      throw new Error(`The persisted research file has changed: ${entry.path}.`);
    }
    return { path: filePath(folders, entry.path, allowed), content };
  });
  // Restore the inputs before the stage header so an interrupted restore can
  // always be retried with the same bytes.
  for (const item of verified.toReversed()) writeOnce(item.path, item.content, true);
}

function archiveConnection() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for the private valuation archive.");
  return neon(url);
}

export async function listResearchStages(quarter: string) {
  const sql = archiveConnection();
  const rows = await sql`select stage from valuation_research_archives where cohort_key = ${quarter}`;
  return new Set(rows.map(({ stage }) => stage as ArchiveStage));
}

export async function listCapturedQuarters(stage: "decision" | "entry" = "decision") {
  const sql = archiveConnection();
  const rows = await sql`select cohort_key from valuation_research_archives where stage = ${stage} order by cohort_key`;
  return rows.map(({ cohort_key }) => String(cohort_key));
}

/** Pin the immutable inputs available when a product review starts. */
export async function listProductReviewStages(throughQuarter: string, observedBy: number) {
  const sql = archiveConnection();
  const rows = await sql`select cohort_key, stage, payload_sha256 from valuation_research_archives
    where cohort_key <= ${throughQuarter} and recorded_at <= ${new Date(observedBy).toISOString()}
      and (stage in ('decision', 'entry') or stage like 'checkpoint-%')
    order by cohort_key, stage`;
  return rows.map(({ cohort_key, stage, payload_sha256 }) => {
    if (!/^\d{4}q[1-4]$/.test(cohort_key) || !/^[a-f0-9]{64}$/.test(payload_sha256) ||
        stage !== "decision" && stage !== "entry" && !isCheckpointStage(stage)) {
      throw new Error("Invalid product review archive metadata.");
    }
    return { quarter: cohort_key as string, stage: stage as "decision" | "entry" | CheckpointStage, sha256: payload_sha256 as string };
  });
}

// Keep source payload batches comfortably within the SQL-over-HTTP request and response limit.
const batchBytes = 8 * 1024 * 1024;
const transportLimit = 48 * 1024 * 1024;

function checkpointObjects(receipt: Record<string, unknown>): string[] {
  const keys = receipt.sourceObjectSha256s ?? [];
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) ||
      new Set(keys).size !== keys.length) throw new Error("Invalid checkpoint source objects.");
  return keys as string[];
}

function* sourceBatches<T>(rows: Iterable<T>, sizeOf: (row: T) => number): Generator<T[]> {
  let batch: T[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = sizeOf(row);
    if (size > transportLimit) throw new Error("A checkpoint source exceeds the archive transport capacity.");
    if (batch.length && bytes + size > batchBytes) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(row);
    bytes += size;
  }
  if (batch.length) yield batch;
}

async function persistCheckpointObjects(sql: ReturnType<typeof archiveConnection>, folders: ArchiveFolders, keys: string[]) {
  if (!keys.length) return;
  const present = await sql`select source_sha256 from valuation_research_source_objects
    where source_sha256 = any(${keys}::text[])`;
  const saved = new Set(present.map(({ source_sha256 }) => source_sha256));
  function* pending() {
    for (const key of keys.filter((key) => !saved.has(key))) {
      const raw = readFileSync(resolve(folders.store, "objects", key));
      if (sha256(raw) !== key) throw new Error("A checkpoint source object has changed.");
      const compressed = gzipSync(raw);
      yield { source_sha256: key, gzip_sha256: sha256(compressed), gzip_base64: compressed.toString("base64") };
    }
  }
  for (const batch of sourceBatches(pending(), ({ gzip_base64 }) => gzip_base64.length + 200)) {
    await sql`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
      select source_sha256, gzip_sha256, gzip_base64
      from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
        as src(source_sha256 text, gzip_sha256 text, gzip_base64 text)
      on conflict (source_sha256) do nothing`;
  }
}

async function restoreCheckpointObjects(sql: ReturnType<typeof archiveConnection>, folders: ArchiveFolders, keys: string[], writeOnce: WriteOnce) {
  const missing = keys.filter((key) => {
    const path = resolve(folders.store, "objects", key);
    if (!existsSync(path)) return true;
    if (sha256(readFileSync(path)) !== key) throw new Error("A local checkpoint source object has changed.");
    return false;
  });
  if (!missing.length) return;
  const sizes = await sql`select source_sha256, octet_length(gzip_base64) as payload_bytes
    from valuation_research_source_objects where source_sha256 = any(${missing}::text[]) order by source_sha256`;
  if (sizes.length !== missing.length) throw new Error("The private checkpoint archive is missing source objects.");
  for (const batch of sourceBatches(sizes, ({ payload_bytes }) => Number(payload_bytes) + 200)) {
    const ids = batch.map(({ source_sha256 }) => String(source_sha256));
    const rows = await sql`select source_sha256, gzip_sha256, gzip_base64 from valuation_research_source_objects
      where source_sha256 = any(${ids}::text[])`;
    if (rows.length !== batch.length) throw new Error("The private checkpoint archive lost a source object.");
    for (const row of rows) {
      const compressed = Buffer.from(row.gzip_base64, "base64");
      if (sha256(compressed) !== row.gzip_sha256) throw new Error("A compressed checkpoint source has changed.");
      const raw = gunzipSync(compressed);
      if (sha256(raw) !== row.source_sha256) throw new Error("An original checkpoint source has changed.");
      writeOnce(resolve(folders.store, "objects", row.source_sha256), raw, true);
    }
  }
}

export async function persistResearchStage(folders: ArchiveFolders, quarter: string, stage: ArchiveStage) {
  const payload = packResearchArchive(folders, quarter, stage);
  const digest = sha256(payload);
  const sql = archiveConnection();
  let parent: string | null = null;
  let requiredStage: string | null = null;
  let sourceObjects: string[] = [];
  if (isCheckpointStage(stage)) {
    const allowed = stagePaths(quarter, stage);
    const receipt = JSON.parse(readFileSync(filePath(folders, allowed[0], allowed), "utf8")) as Record<string, unknown> &
      { supersedes?: { sha256: string } };
    parent = receipt.supersedes?.sha256 ?? "root";
    sourceObjects = checkpointObjects(receipt);
    if (parent !== "root" && !/^[a-f0-9]{64}$/.test(parent)) throw new Error("Invalid parent checkpoint.");
    requiredStage = parent === "root" ? "entry" : `${stage.slice(0, "checkpoint-1-".length)}${parent}`;
  }
  try {
    await persistCheckpointObjects(sql, folders, sourceObjects);
    const complete = sourceObjects.length
      ? sql`and not exists (select 1 from unnest(${sourceObjects}::text[]) as expected(digest)
          where not exists (select 1 from valuation_research_source_objects where source_sha256 = expected.digest))`
      : sql``;
    await sql`insert into valuation_research_archives (cohort_key, stage, payload_sha256, payload_base64, parent_checkpoint)
      select ${quarter}, ${stage}, ${digest}, ${payload.toString("base64")}, ${parent}
      where (${requiredStage}::text is null or exists (
        select 1 from valuation_research_archives where cohort_key = ${quarter} and stage = ${requiredStage}
      )) ${complete}
      on conflict do nothing`;
  } catch (error) {
    // PostgreSQL can include the rejected row and its private payload in an error.
    const state = (error as { code?: unknown } | null)?.code;
    const detail = typeof state === "string" && /^[0-9A-Z]{5}$/.test(state) ? ` (SQLSTATE ${state})` : "";
    throw new Error(`Could not write the private ${stage} valuation archive for ${quarter}${detail}.`);
  }
  const [existing] = await sql`select payload_sha256 from valuation_research_archives
    where cohort_key = ${quarter} and stage = ${stage}`;
  if (existing?.payload_sha256 !== digest) {
    throw new Error(`The private ${stage} archive conflicts with existing evidence or is missing its preceding stage for ${quarter}.`);
  }
  return digest;
}

export async function restoreResearchStage(folders: ArchiveFolders, quarter: string, stage: ArchiveStage,
  writeOnce: WriteOnce, options: { loadCheckpointSources?: boolean; expectedSha256?: string } = {}) {
  const sql = archiveConnection();
  const [row] = await sql`select payload_sha256, payload_base64 from valuation_research_archives
    where cohort_key = ${quarter} and stage = ${stage}`;
  if (!row) throw new Error(`No private ${stage} archive recorded for ${quarter}.`);
  if (options.expectedSha256 && row.payload_sha256 !== options.expectedSha256) {
    throw new Error(`The pinned private ${stage} archive changed for ${quarter}.`);
  }
  const payload = Buffer.from(row.payload_base64, "base64");
  if (!isCheckpointStage(stage) || options.loadCheckpointSources === false) {
    unpackResearchArchive(folders, quarter, stage, payload, row.payload_sha256, writeOnce);
    return;
  }
  const allowed = stagePaths(quarter, stage);
  const manifestPath = filePath(folders, allowed[0], allowed);
  let manifest: Buffer | undefined;
  unpackResearchArchive(folders, quarter, stage, payload, row.payload_sha256, (path, bytes, allowRepeat) => {
    if (path === manifestPath) manifest = bytes;
    else writeOnce(path, bytes, allowRepeat);
  });
  if (!manifest) throw new Error("Missing checkpoint receipt.");
  await restoreCheckpointObjects(sql, folders, checkpointObjects(JSON.parse(manifest.toString("utf8"))), writeOnce);
  writeOnce(manifestPath, manifest, true);
}
