import { neon } from "@neondatabase/serverless";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

export type CheckpointStage = `checkpoint-${1 | 3 | 5 | 7}-${string}`;
export type ArchiveStage = "prepared" | "decision" | "entry" | "review" | "monitor" | CheckpointStage;
export type ArchiveFolders = { store: string; ledger: string };
type PackedFile = { path: string; sha256: string; payload: string };
type Archive = { schemaVersion: 1; quarter: string; stage: ArchiveStage; files: PackedFile[] };
export type WriteOnce = (path: string, bytes: Buffer, sameBytesAllowed: true) => void;

const decision = ["manifest.json", "forecasts.jsonl", "portfolios.json"];
export const isCheckpointStage = (stage: string): stage is CheckpointStage => /^checkpoint-[1357]-[a-f0-9]{64}$/.test(stage);

function stagePaths(quarter: string, stage: ArchiveStage) {
  if (!/^\d{4}q[1-4]$/.test(quarter)) throw new Error("Invalid research archive quarter.");
  if (stage === "prepared") return [`prepared/${quarter}.json`];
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
  const references = stage === "prepared"
    ? [manifest.inputsSha256, modelDigest("legacy"), modelDigest("incumbent"), modelDigest("checkout")]
    : stage === "decision"
      ? [manifest.quotesSha256, manifest.modelInputsSha256, manifest.preparedSha256]
      : stage === "entry" ? [manifest.quoteEvidenceSha256]
        : isCheckpointStage(stage) ? [manifest.evidenceSha256, ...(Array.isArray(manifest.secSourceObjects) ? manifest.secSourceObjects : [])] : [];
  if (stage === "entry" && manifest.unfilledEvidenceSha256 !== null) references.push(manifest.unfilledEvidenceSha256);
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

export async function listCapturedQuarters() {
  const sql = archiveConnection();
  const rows = await sql`select cohort_key from valuation_research_archives where stage = 'decision' order by cohort_key`;
  return rows.map(({ cohort_key }) => String(cohort_key));
}

export async function persistResearchStage(folders: ArchiveFolders, quarter: string, stage: ArchiveStage) {
  const payload = packResearchArchive(folders, quarter, stage);
  const digest = sha256(payload);
  const sql = archiveConnection();
  let parent: string | null = null;
  let requiredStage: string | null = null;
  if (isCheckpointStage(stage)) {
    const allowed = stagePaths(quarter, stage);
    const receipt = JSON.parse(readFileSync(filePath(folders, allowed[0], allowed), "utf8")) as { supersedes?: { sha256: string } };
    parent = receipt.supersedes?.sha256 ?? "root";
    if (parent !== "root" && !/^[a-f0-9]{64}$/.test(parent)) throw new Error("Invalid parent checkpoint.");
    requiredStage = parent === "root" ? "entry" : `${stage.slice(0, "checkpoint-1-".length)}${parent}`;
  }
  try {
    await sql`insert into valuation_research_archives (cohort_key, stage, payload_sha256, payload_base64, parent_checkpoint)
      select ${quarter}, ${stage}, ${digest}, ${payload.toString("base64")}, ${parent}
      where ${requiredStage}::text is null or exists (
        select 1 from valuation_research_archives where cohort_key = ${quarter} and stage = ${requiredStage}
      )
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

export async function restoreResearchStage(folders: ArchiveFolders, quarter: string, stage: ArchiveStage, writeOnce: WriteOnce) {
  const sql = archiveConnection();
  const [row] = await sql`select payload_sha256, payload_base64 from valuation_research_archives
    where cohort_key = ${quarter} and stage = ${stage}`;
  if (!row) throw new Error(`No private ${stage} archive recorded for ${quarter}.`);
  unpackResearchArchive(folders, quarter, stage, Buffer.from(row.payload_base64, "base64"), row.payload_sha256, writeOnce);
}
