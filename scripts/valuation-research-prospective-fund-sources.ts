import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SaxesParser } from "saxes";
import { exchangeDate } from "../src/lib/market-price.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { confirmedShareClasses, readProspectiveEquityRoster } from "./valuation-research-prospective-universe-screen.ts";
import { isDate } from "./valuation-research-time.ts";

const origin = "https://www.sec.gov";
type FundIdentity = { ticker: string; cik: string; series: string | null };
const localAcceptance = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
type ReadSource = (name: string, url: string) => Promise<Buffer>;
type Mode = "collect" | "retrospective";
type SourcePins = Record<string, { url: string; sha256: string }>;
const firstLargeCapQuarter = "2027q1";
export const largeCapExpansionFile = "research/valuation/prospective-public-largecap-expansion-registration.json";
const largeFunds: FundIdentity[] = [
  { ticker: "SPY", cik: "884394", series: null },
  { ticker: "IVV", cik: "1100663", series: "S000004310" },
];
export const spyCrosswalkSource = "https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-spy.xlsx";
type SponsorCrosswalk = { date: string; holdings: Record<string, { ticker: string; sourceRow: number }> };
type LargeCapStatus = { status: "included"; registrationSha256: string; sponsorHoldingsDate: string; corroboratedClasses: number }
  | { status: "unavailable"; registrationSha256: string; reason: string };

export class FundRosterUnavailable extends Error {}

export function priorFundReportDate(quarter: string) {
  const match = /^(\d{4})q([1-4])$/.exec(quarter);
  assert.ok(match, "Use a quarter such as 2026q4.");
  return new Date(Date.UTC(Number(match[1]), (Number(match[2]) - 1) * 3, 0)).toISOString().slice(0, 10);
}

function decisionTime(quarter: string, mode: Mode, historicalClose?: string) {
  if (historicalClose) {
    assert.equal(mode, "retrospective", "A live collection uses the registered calendar.");
    assert.match(historicalClose, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.equal(new Date(historicalClose).toISOString(), historicalClose.replace("Z", ".000Z"));
    const period = priorFundReportDate(quarter);
    const daysToClose = (Date.parse(historicalClose) - Date.parse(period)) / 86_400_000;
    assert.ok(daysToClose > 80 && daysToClose < 93, "Supply the historical quarter-end market close.");
    return historicalClose;
  }
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  return prospectiveQuarter(calendar, quarter).decision.closeAt;
}

function readCatalog(bytes: Buffer) {
  const entries: Record<string, string>[] = [];
  const path: string[] = [];
  let entry: Record<string, string> | undefined;
  const parser = new SaxesParser();
  parser.on("opentag", ({ name }) => {
    path.push(name);
    if (path.join("/") === "feed/entry") entry = {};
  });
  parser.on("text", (value) => {
    if (!entry) return;
    const field = path.slice(2).join("/");
    entry[field] = (entry[field] ?? "") + value;
  });
  parser.on("closetag", () => {
    if (entry && path.length === 2) {
      entries.push(entry);
      entry = undefined;
    }
    path.pop();
  });
  parser.write(bytes.toString("latin1")).close();
  return entries.filter((row) => row["content/filing-type"] === "NPORT-P").map((row) => {
    const accession = row["content/accession-number"];
    assert.match(accession, /^\d{10}-\d{2}-\d{6}$/);
    assert.match(row.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-0[45]:00$/);
    const acceptedAt = new Date(row.updated).toISOString();
    return { accession, acceptedAt, indexUrl: row["content/filing-href"] };
  }).sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt) || b.accession.localeCompare(a.accession));
}

export function verifyOriginalFundIdentity(xml: string, fund: FundIdentity, reportDate: string) {
  assert.ok(xml.includes(`<regCik>${fund.cik.padStart(10, "0")}</regCik>`), `${fund.ticker} registrant differs.`);
  if (fund.series) assert.ok(xml.includes(`<seriesId>${fund.series}</seriesId>`), `${fund.ticker} series differs.`);
  assert.ok(xml.includes(`<repPdDate>${reportDate}</repPdDate>`), `${fund.ticker} reporting date differs.`);
}

export async function readOriginalFundFiling(fund: FundIdentity, reportDate: string, cutoff: number, read: ReadSource) {
  const prefix = fund.ticker.toLowerCase();
  const searchId = fund.series ?? fund.cik.padStart(10, "0");
  const catalogUrl = `${origin}/cgi-bin/browse-edgar?action=getcompany&CIK=${searchId}&type=NPORT-P&owner=exclude&count=20&output=atom`;
  const catalog = await read(`${prefix}-catalog.atom`, catalogUrl);
  for (const { accession, acceptedAt, indexUrl } of readCatalog(catalog)) {
    if (Date.parse(acceptedAt) >= cutoff) continue;
    // A filing accepted before its reporting quarter ended cannot contain that quarter's report.
    if (localAcceptance.format(new Date(acceptedAt)).slice(0, 10) < reportDate) break;
    const directory = `${origin}/Archives/edgar/data/${fund.cik}/${accession.replaceAll("-", "")}/`;
    assert.equal(indexUrl, `${directory}${accession}-index.htm`);
    const index = (await read(`${prefix}-${accession}-index.html`, indexUrl)).toString("utf8");
    const indexedAcceptance = index.match(/>Accepted<\/div>\s*<div class="info">([\d :\-]+)<\/div>/)?.[1];
    assert.equal(indexedAcceptance, localAcceptance.format(new Date(acceptedAt)), `${fund.ticker} EDGAR acceptance differs.`);
    const indexedPeriod = index.match(/>Period of Report<\/div>\s*<div class="info">(\d{4}-\d{2}-\d{2})<\/div>/)?.[1];
    assert.ok(indexedPeriod, `${fund.ticker} has no reporting period in the filing index.`);
    if (indexedPeriod !== reportDate) continue;

    const filingUrl = `${directory}primary_doc.xml`;
    assert.ok(index.includes(`href="${new URL(filingUrl).pathname}"`), `${fund.ticker} original XML link is missing.`);
    const bytes = await read(`${prefix}-${accession}.xml`, filingUrl);
    verifyOriginalFundIdentity(bytes.toString("utf8"), fund, reportDate);
    return { bytes, filingUrl, accession, acceptedAt };
  }
  throw new FundRosterUnavailable(`${fund.ticker} has no original ${reportDate} report in its SEC catalog before the cutoff.`);
}

async function readFund(fund: FundIdentity, reportDate: string, cutoff: number, read: ReadSource) {
  const { bytes, accession, acceptedAt } = await readOriginalFundFiling(fund, reportDate, cutoff, read);
  const data = readProspectiveEquityRoster(bytes.toString("utf8"));
  const { roster, excludedUnlistedZeroValueClaims } = data;
  assert.equal(roster.period, reportDate);
  return {
    ...data,
    metadata: { ...fund, accession, acceptedAt, allHoldings: roster.originalHoldings + excludedUnlistedZeroValueClaims,
      longEquityClasses: roster.rows.length, excludedUnlistedZeroValueClaims },
  };
}

function largeCapPolicy(quarter: string, cutoff: number) {
  if (quarter < firstLargeCapQuarter) return null;
  const bytes = readFileSync(largeCapExpansionFile);
  const policy = JSON.parse(bytes.toString("utf8"));
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.firstEligibleQuarter, firstLargeCapQuarter);
  assert.deepEqual([policy.funds.primary, policy.funds.corroboration], largeFunds.map(({ ticker }) => ticker));
  assert.ok(Date.parse(policy.registeredAt) < cutoff);
  return sha256(bytes);
}

export async function readLargeCapFundSources(reportDate: string, cutoff: number, read: ReadSource) {
  const funds = [];
  for (const fund of largeFunds) funds.push(await readFund(fund, reportDate, cutoff, read));
  const raw = await read("spy-sponsor-holdings.xlsx", spyCrosswalkSource);
  const crosswalk = JSON.parse(execFileSync(process.env.AMBER_SHADOW_PYTHON ?? "python3",
    ["scripts/valuation-research-spy-crosswalk.py"], { input: raw, encoding: "utf8" })) as SponsorCrosswalk;
  assert.ok(isDate(crosswalk.date) && crosswalk.date >= reportDate && crosswalk.date <= exchangeDate(cutoff),
    "The SPY ticker crosswalk must be dated within the registered holding and collection window.");
  const [spy, ivv] = funds;
  const matchedClasses = confirmedShareClasses(spy, ivv).filter(({ securityId }) =>
    spy.levelOneUsdMarks.has(securityId) && ivv.levelOneUsdMarks.has(securityId));
  assert.ok(matchedClasses.length, "SPY and IVV have no corroborated USD common stocks.");
  return { funds, crosswalk, matchedClasses };
}

export async function assembleProspectiveFundSources(mode: Mode, quarter: string, startedAt: string, read: ReadSource,
  historicalClose?: string, previousUnavailable?: Extract<LargeCapStatus, { status: "unavailable" }>) {
  const identityBytes = readFileSync("research/valuation/prospective-universe-screen-2026q4.json");
  const identitySha256 = sha256(identityBytes);
  const { fundRosterReceiptSha256 } = JSON.parse(readFileSync("research/valuation/prospective-public-shadow-registration-2026q4.json", "utf8"));
  assert.equal(identitySha256, fundRosterReceiptSha256);
  const { funds: identities } = JSON.parse(identityBytes.toString("utf8")) as { funds: FundIdentity[] };
  const reportDate = priorFundReportDate(quarter);
  const decisionClose = decisionTime(quarter, mode, historicalClose);
  const decision = Date.parse(decisionClose);
  const start = Date.parse(startedAt);
  const cutoff = Math.min(decision, start);
  assert.ok(Number.isFinite(cutoff) && (mode === "collect" ? start < decision : start >= decision),
    "Live observations must precede the decision. Retrospective observations must follow it.");
  const sources: SourcePins = {};
  const archiveInto = (pins: SourcePins): ReadSource => async (name, url) => {
    const bytes = await read(name, url);
    pins[name] = { url, sha256: sha256(bytes) };
    return bytes;
  };
  const parsed: Awaited<ReturnType<typeof readFund>>[] = [];
  for (const fund of identities) parsed.push(await readFund(fund, reportDate, cutoff, archiveInto(sources)));
  const countPair = (primary: string, peer: string) => {
    const first = parsed.find(({ metadata }) => metadata.ticker === primary);
    const second = parsed.find(({ metadata }) => metadata.ticker === peer);
    assert.ok(first && second);
    return confirmedShareClasses(first, second).length;
  };
  const expansion = largeCapPolicy(quarter, decision);
  const formationDay = mode === "collect" && exchangeDate(start) === exchangeDate(decision);
  let largeCap: LargeCapStatus | undefined;
  let largeCapFundSources: Awaited<ReturnType<typeof readLargeCapFundSources>> | undefined;
  if (previousUnavailable) {
    assert.ok(expansion && formationDay && previousUnavailable.registrationSha256 === expansion && previousUnavailable.reason);
    largeCap = previousUnavailable;
  } else if (expansion) {
    const additionalSources: SourcePins = {};
    try {
      largeCapFundSources = await readLargeCapFundSources(reportDate, cutoff, archiveInto(additionalSources));
    } catch (error) {
      if (!formationDay) throw new FundRosterUnavailable(`Large-cap roster sources unavailable: ${(error as Error).message}`);
      largeCap = { status: "unavailable", registrationSha256: expansion, reason: (error as Error).message };
    }
    if (largeCapFundSources) {
      Object.assign(sources, additionalSources);
      parsed.push(...largeCapFundSources.funds);
      largeCap = { status: "included", registrationSha256: expansion, sponsorHoldingsDate: largeCapFundSources.crosswalk.date,
        corroboratedClasses: largeCapFundSources.matchedClasses.length };
    }
  }
  const receipt = {
    schemaVersion: 1, mode, quarter, reportDate, decisionClose, startedAt, historicalClose: historicalClose ?? null,
    identitySha256, funds: parsed.map(({ metadata }) => metadata),
    corroboratedShareClasses: { midCap: countPair("IJH", "MDY"), smallCap: countPair("IJR", "SPSM") }, sources,
    ...(largeCap ? { largeCap } : {}),
  };
  return { receipt, funds: parsed, largeCapFundSources };
}

function completeReceipt(receipt: Awaited<ReturnType<typeof assembleProspectiveFundSources>>["receipt"], observedAt: string) {
  const end = Date.parse(observedAt);
  assert.ok(end >= Date.parse(receipt.startedAt), "The observation precedes the source collection.");
  if (receipt.mode === "collect") assert.ok(end < Date.parse(receipt.decisionClose), "Collection crossed the live decision cutoff.");
  return { ...receipt, observedAt };
}

export async function replayProspectiveFundSources(directory: string, quarter?: string) {
  const bytes = readFileSync(join(directory, "receipt.json"));
  const saved = JSON.parse(bytes.toString("utf8")) as ReturnType<typeof completeReceipt>;
  if (quarter) assert.equal(saved.quarter, quarter);
  assert.ok(saved.mode === "collect" || saved.mode === "retrospective");
  const { receipt, funds, largeCapFundSources } = await assembleProspectiveFundSources(saved.mode, saved.quarter, saved.startedAt, async (name, url) => {
    const sourceBytes = readFileSync(join(directory, name));
    assert.deepEqual(saved.sources[name], { url, sha256: sha256(sourceBytes) }, `Archived SEC source differs for ${name}.`);
    return sourceBytes;
  }, saved.historicalClose ?? undefined, saved.largeCap?.status === "unavailable" ? saved.largeCap : undefined);
  assert.equal(JSON.stringify(completeReceipt(receipt, saved.observedAt), null, 2) + "\n", bytes.toString("utf8"));
  return { receipt: saved, funds, largeCapFundSources, sha256: sha256(bytes), bytes };
}

export async function collectProspectiveFundSources(command: Mode, quarter: string, directory: string, historicalClose?: string) {
  assert.ok(!existsSync(directory), "Supply a fresh source directory.");
  const files = new Map<string, Buffer>();
  const { receipt } = await assembleProspectiveFundSources(command, quarter, new Date().toISOString(), async (name, url) => {
    const response = await fetch(url, {
      headers: { "User-Agent": process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com" },
      redirect: "error", signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) throw new Error(`SEC HTTP ${response.status} for ${url}.`);
    const bytes = Buffer.from(await response.arrayBuffer());
    files.set(name, bytes);
    return bytes;
  }, historicalClose);
  const serialized = JSON.stringify(completeReceipt(receipt, new Date().toISOString()), null, 2) + "\n";
  const temporary = mkdtempSync(join(dirname(directory), ".fund-sources-"));
  try {
    for (const name of Object.keys(receipt.sources)) writeFileSync(join(temporary, name), files.get(name)!);
    writeFileSync(join(temporary, "receipt.json"), serialized);
    assert.ok(!existsSync(directory), "Source directory already exists.");
    renameSync(temporary, directory);
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
  return serialized;
}

if (import.meta.main) {
  const [command, quarter, directory, historicalClose] = process.argv.slice(2);
  assert.ok((command === "collect" || command === "retrospective" || command === "replay") && quarter && directory,
    "Use <collect|retrospective|replay> <quarter> <archive-directory> [historical-close-for-retrospective].");
  if (command === "replay") {
    assert.equal(historicalClose, undefined);
    process.stdout.write((await replayProspectiveFundSources(directory, quarter)).bytes);
  } else {
    process.stdout.write(await collectProspectiveFundSources(command, quarter, directory, historicalClose));
  }
}
