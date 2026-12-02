import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { encode } from "./valuation-research-engine-archive.ts";

const maxPayload = 16 * 1024 * 1024;
const maxRevisions = 1000;
const hashPattern = /^[a-f0-9]{64}$/;
export type HostedReviewSeries = "public" | "product";
const reviewTable = (series: HostedReviewSeries) => {
  if (series === "public") return "valuation_research_public_reviews";
  if (series === "product") return "valuation_research_product_reviews";
  throw new Error("Invalid hosted review series.");
};
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const validQuarter = (quarter: string) => {
  if (!/^[0-9]{4}q[1-4]$/.test(quarter)) throw new Error("Invalid public review quarter.");
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const time = (value: unknown): number => {
  if (typeof value !== "string") throw new Error("Invalid public review clock.");
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) throw new Error("Invalid public review clock.");
  return date.getTime();
};

// Validate the shared review envelope. The caller verifies underlying formation evidence.
export function validateHostedQuarterlyReview(quarter: string, bytes: Buffer, series: HostedReviewSeries = "public") {
  reviewTable(series);
  validQuarter(quarter);
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxPayload) throw new Error("Invalid public review size.");
  const report: unknown = JSON.parse(bytes.toString("utf8"));
  if (!isObject(report) || !bytes.equals(Buffer.from(encode(report))) || report.schemaVersion !== 1 ||
      report.reviewQuarter !== quarter || typeof report.calendarSha256 !== "string" || !hashPattern.test(report.calendarSha256) ||
      !Number.isSafeInteger(report.minimumMaturedCohorts) || (report.minimumMaturedCohorts as number) < 1 ||
      !Array.isArray(report.cohortStatus) || !Array.isArray(report.pairedEvidence) ||
      !Array.isArray(report.formations) || !Array.isArray(report.archiveIssues) ||
      typeof report.afterDeadline !== "boolean" ||
      (series === "product" && (report.mode !== "product-quarterly-review" ||
        typeof report.hostedInputsSha256 !== "string" || !hashPattern.test(report.hostedInputsSha256))) ||
      (report.hostedInputsSha256 !== undefined && (typeof report.hostedInputsSha256 !== "string" ||
        !hashPattern.test(report.hostedInputsSha256))) ||
      (report.supersedes !== undefined && (typeof report.supersedes !== "string" || !hashPattern.test(report.supersedes)))) {
    throw new Error("Invalid public quarterly review envelope.");
  }
  const opened = time(report.reviewOpensAt), due = time(report.reviewDueAt), reviewed = time(report.reviewedAt);
  if (opened > due || reviewed < opened || report.afterDeadline !== (reviewed > due)) {
    throw new Error("Invalid public quarterly review window.");
  }
  return { sha256: digest(bytes), parentSha256: (report.supersedes as string | undefined) ?? null };
}

function database() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for hosted public review storage.");
  return new Client({ connectionString, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

type Row = { payload_sha256: string; parent_sha256: string | null };
export type HostedQuarterlyReview = { sha256: string; parentSha256: string | null; bytes: Buffer };

export async function verifyHostedQuarterlyReviewAccess(series: HostedReviewSeries = "public") {
  const table = reviewTable(series);
  const client = database();
  try {
    await client.connect();
    const row = (await client.query<{ can_read: boolean; can_insert: boolean }>(`select
      has_table_privilege(current_user, to_regclass('public.${table}'), 'SELECT') as can_read,
      has_table_privilege(current_user, to_regclass('public.${table}'), 'INSERT') as can_insert`)).rows[0];
    if (!row?.can_read || !row.can_insert) throw new Error("Hosted quarterly review read/write access is unavailable.");
  } finally { await client.end(); }
}

export async function saveHostedQuarterlyReview(quarter: string, bytes: Buffer, series: HostedReviewSeries = "public") {
  const table = reviewTable(series);
  const checked = validateHostedQuarterlyReview(quarter, bytes, series);
  if (checked.parentSha256 === checked.sha256) throw new Error("A public review cannot supersede itself.");
  const client = database();
  try {
    await client.connect();
    const inserted = await client.query<Row>(`insert into ${table}
      (quarter, payload_sha256, parent_sha256, payload)
      select $1, $2, $3, $4 where $3::text is null or exists
        (select 1 from ${table} where quarter = $1 and payload_sha256 = $3)
      on conflict do nothing returning payload_sha256, parent_sha256`,
    [quarter, checked.sha256, checked.parentSha256, bytes]);
    if (inserted.rowCount === 1) return { ...checked, status: "stored" as const };
    const row = (await client.query<Row>(`select payload_sha256, parent_sha256 from ${table}
      where quarter = $1 and payload_sha256 = $2`, [quarter, checked.sha256])).rows[0];
    if (row && row.parent_sha256 === checked.parentSha256) return { ...checked, status: "already-stored" as const };
    throw new Error("Public quarterly review conflicts with its immutable chain or has a missing parent.");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Public quarterly review conflicts")) throw error;
    throw new Error(`Could not store the private ${series} quarterly review.`);
  } finally { await client.end(); }
}

export async function loadHostedQuarterlyReviewChain(quarter: string, series: HostedReviewSeries = "public"): Promise<HostedQuarterlyReview[]> {
  const table = reviewTable(series);
  validQuarter(quarter);
  const client = database();
  try {
    await client.connect();
    const rows = (await client.query<Row>(`select payload_sha256, parent_sha256 from ${table}
      where quarter = $1 order by payload_sha256 limit $2`, [quarter, maxRevisions + 1])).rows;
    if (rows.length > maxRevisions) throw new Error("Too many public quarterly review revisions.");
    const children = new Map<string | null, Row>();
    for (const row of rows) {
      if (children.has(row.parent_sha256)) throw new Error("The public quarterly review chain forks.");
      children.set(row.parent_sha256, row);
    }
    const chain: HostedQuarterlyReview[] = [];
    let parent: string | null = null;
    while (children.has(parent)) {
      const row: Row = children.get(parent)!;
      children.delete(parent);
      const stored = (await client.query<{ payload: Buffer }>(`select payload from ${table}
        where quarter = $1 and payload_sha256 = $2`, [quarter, row.payload_sha256])).rows[0];
      if (!stored) throw new Error("The public quarterly review chain is incomplete.");
      const checked = validateHostedQuarterlyReview(quarter, stored.payload, series);
      if (checked.sha256 !== row.payload_sha256 || checked.parentSha256 !== parent) {
        throw new Error("The public quarterly review chain failed integrity verification.");
      }
      chain.push({ ...checked, bytes: stored.payload });
      parent = checked.sha256;
    }
    if (children.size) throw new Error("The public quarterly review chain is disconnected.");
    return chain;
  } finally { await client.end(); }
}

// Only writes new local files. Revisions are installed first and the root last,
// so the existing reviewer never observes an advertised incomplete chain.
export async function restoreHostedQuarterlyReviews(root: string, quarter: string) {
  const chain = await loadHostedQuarterlyReviewChain(quarter);
  if (!chain.length) return { status: "missing" as const, quarter };
  const reviews = join(root, "public-shadow-quarterly-reviews");
  const rootFile = join(reviews, `${quarter}.json`);
  const revisionDir = join(reviews, `${quarter}-revisions`);
  mkdirSync(reviews, { recursive: true, mode: 0o700 });
  if (existsSync(rootFile) || existsSync(revisionDir)) throw new Error("Restore public reviews into a fresh quarter destination.");
  const temp = mkdtempSync(join(reviews, ".restore-"));
  let madeRevisionDir = false;
  try {
    for (const [index, item] of chain.entries()) {
      const path = join(temp, String(index));
      writeFileSync(path, item.bytes, { flag: "wx", mode: 0o600 });
    }
    if (chain.length > 1) {
      mkdirSync(revisionDir, { mode: 0o700 });
      madeRevisionDir = true;
      for (const [index, item] of chain.entries()) {
        if (index) linkSync(join(temp, String(index)), join(revisionDir, `after-${item.parentSha256}.json`));
      }
    }
    linkSync(join(temp, "0"), rootFile);
    const head = chain.at(-1)!;
    const { hostedInputsSha256 } = JSON.parse(head.bytes.toString("utf8")) as { hostedInputsSha256?: string };
    return { status: "restored" as const, quarter, sha256: head.sha256, revisions: chain.length - 1, hostedInputsSha256 };
  } catch (error) {
    if (madeRevisionDir) rmSync(revisionDir, { recursive: true, force: true });
    throw error;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
