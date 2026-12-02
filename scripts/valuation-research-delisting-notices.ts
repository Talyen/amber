import { neon } from "@neondatabase/serverless";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { exchangeDate } from "../src/lib/market-price.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { isDate } from "./valuation-research-time.ts";

const archives = "https://www.sec.gov/Archives";
const forms = new Set(["25", "25/A", "25-NSE", "25-NSE/A"]);
const masterName = /^master\.(\d{4})(\d{2})(\d{2})\.idx$/;
const masterHeader = "CIK|Company Name|Form Type|Date Filed|File Name";
type Download = (path: string) => Promise<Buffer>;

function quarter(date: string) {
  return `${date.slice(0, 4)}/QTR${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
}

function daysBefore(date: string, days: number) {
  return new Date(Date.parse(date) - days * 86_400_000).toISOString().slice(0, 10);
}

export function readDelistingNotices(indexDate: string, bytes: Buffer) {
  const lines = bytes.toString("latin1").trimEnd().split(/\r?\n/);
  const header = lines.findIndex((line) => line.trim() === masterHeader);
  const received = lines.find((line) => line.startsWith("Last Data Received:"))?.split(":")[1]?.trim();
  const receivedDate = received ? Date.parse(`${received} UTC`) : NaN;
  if (!isDate(indexDate) || header < 0 || !/^[-]+$/.test(lines[header + 1]?.trim() ?? "") ||
      receivedDate !== Date.parse(indexDate)) throw new Error(`Invalid SEC master index for ${indexDate}.`);
  const notices = new Map<string, { issuerId: string; issuerName: string; filedDate: string; form: string; filingUrl: string }>();
  for (const row of lines.slice(header + 2)) {
    if (!row.trim()) continue;
    const fields = row.trim().split("|");
    if (fields.length !== 5) throw new Error(`Invalid SEC master index row for ${indexDate}.`);
    const [cik, issuerName, form, filed, path] = fields;
    if (!forms.has(form)) continue;
    const filedDate = filed.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
    if (!/^\d{1,10}$/.test(cik) || !issuerName.trim() || !isDate(filedDate) || filedDate > indexDate ||
        !new RegExp(`^edgar/data/${cik}/[0-9]{10}-[0-9]{2}-[0-9]{6}\\.txt$`).test(path)) {
      throw new Error(`Invalid Form 25 index row for ${indexDate}.`);
    }
    notices.set(row.trim(), { issuerId: cik.padStart(10, "0"), issuerName, filedDate, form, filingUrl: `${archives}/${path}` });
  }
  return { schemaVersion: 1, indexDate, sourceSha256: sha256(bytes), notices: [...notices.values()] };
}

export async function collectDelistingNotices(from: string, through: string, download: Download,
  alreadyCaptured: ReadonlySet<string>, save: (receipt: ReturnType<typeof readDelistingNotices>, raw: Buffer) => Promise<void>) {
  if (!isDate(from) || !isDate(through) || from > through) throw new Error("Invalid SEC index collection dates.");
  const quarters = new Set<string>();
  for (let day = from; day <= through; day = daysBefore(day, -1)) quarters.add(quarter(day));
  const result = { published: 0, scanned: 0, alreadyCaptured: 0, notices: 0 };
  for (const period of quarters) {
    const base = `/edgar/daily-index/${period}/`;
    const directory = JSON.parse((await download(`${base}index.json`)).toString("utf8"))?.directory;
    if (directory?.name !== `daily-index/${period}/` || !Array.isArray(directory.item)) {
      throw new Error(`Invalid SEC daily index directory for ${period}.`);
    }
    const dates = new Set<string>();
    for (const item of directory.item) {
      const match = typeof item?.name === "string" && masterName.exec(item.name);
      if (!match) continue;
      const [, year, month, day] = match;
      const date = `${year}-${month}-${day}`;
      if (!isDate(date) || quarter(date) !== period || dates.has(date)) {
        throw new Error(`Unexpected SEC master index name for ${period}.`);
      }
      dates.add(date);
    }
    for (const date of [...dates].sort()) {
      if (date < from || date > through) continue;
      result.published++;
      if (alreadyCaptured.has(date)) {
        result.alreadyCaptured++;
        continue;
      }
      const raw = await download(`${base}master.${date.replaceAll("-", "")}.idx`);
      const receipt = readDelistingNotices(date, raw);
      await save(receipt, raw);
      result.scanned++;
      result.notices += receipt.notices.length;
    }
  }
  return result;
}

async function main() {
  const { values } = parseArgs({
    options: { from: { type: "string" }, through: { type: "string" }, archive: { type: "boolean" }, read: { type: "boolean" }, verify: { type: "boolean" } },
  });
  const today = exchangeDate(Date.now());
  const through = values.through ?? daysBefore(today, 1);
  if (!isDate(through) || through >= today) throw new Error("Use an SEC index end date before today in New York.");
  const from = values.from ?? daysBefore(through, 20);
  if (!isDate(from) || from > through || [values.archive, values.read, values.verify].filter(Boolean).length > 1) {
    throw new Error("Use an ordered date range with at most one of --archive or --read.");
  }
  if (values.verify) {
    const { verifyHostedDelistingAccess } = await import("./valuation-research-delisting-store.ts");
    await verifyHostedDelistingAccess();
    console.log(JSON.stringify({ status: "ready", from, through }));
    return;
  }
  const database = process.env.DATABASE_URL;
  if ((values.archive || values.read) && !database) throw new Error("DATABASE_URL is required for the private delisting archive.");
  const sql = (values.archive || values.read) && database ? neon(database) : null;
  if (values.read && sql) {
    const receipts = await sql`select index_date::text as "indexDate", source_sha256 as "sourceSha256", notices,
        recorded_at as "recordedAt" from valuation_research_delisting_indexes
      where index_date between ${from}::date and ${through}::date order by index_date, recorded_at, source_sha256`;
    console.log(JSON.stringify({ from, through, receipts }));
    return;
  }
  const agent = process.env.SEC_USER_AGENT;
  if (!agent) throw new Error("Set SEC_USER_AGENT with the organization name and contact email.");
  const storage = values.archive ? await import("./valuation-research-delisting-store.ts") : null;
  // Old notice-only rows are deliberately retried to acquire their original indexes.
  const existing = storage && !values.from && !values.through
    ? await storage.verifiedHostedDelistingDates(from, through) : new Set<string>();
  const result = await collectDelistingNotices(from, through, async (path) => {
    await delay(350);
    const response = await fetch(archives + path, {
      headers: { "User-Agent": agent }, signal: AbortSignal.timeout(20_000), redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`SEC HTTP ${response.status} for ${path}.`);
    }
    return Buffer.from(await response.arrayBuffer());
  }, existing, async (receipt, raw) => {
    if (storage) await storage.saveHostedDelistingIndex(receipt, raw);
  });
  console.log(JSON.stringify({ mode: sql ? "archived" : "read-only", from, through, ...result }));
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Delisting archive failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Delisting archive failed.");
    process.exitCode = 1;
  }
}
