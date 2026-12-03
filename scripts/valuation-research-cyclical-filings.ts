import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseOriginalFilings, type OriginalFiling } from "./valuation-research-actuals.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { createResearchEdgarDownload } from "./valuation-research-sec-checkpoints.ts";
import { flowTags } from "./valuation-research-sec.ts";
import { filingAvailableAt, isDate, type ExchangeSession } from "./valuation-research-time.ts";

type Ref = { sha256: string; bytes: number };
type Candidate = { cik: string; name: string; sic: number };
type Position = { sourceRow: number; name: string; identityStatus: string; candidates: Candidate[] };
type Roster = { decisionAt: string; positions: Position[] };
type Registration = { schemaVersion: number; catalogFrom: string; minimumAnnualPeriods: number;
  annualPeriodMinDays: number; annualPeriodMaxDays: number; maximumAnnualAgeDays: number };
type FilingCatalog = { cik: number | string; filings: { files: { name: string; filingFrom: string; filingTo: string }[] } };
type Fact = { accn: string; start?: string; end: string; val: number };
type CompanyFacts = { cik: number | string; facts: { "us-gaap"?: Record<string, { units: Record<string, Fact[]> }> } };

const root = ".valuation-backtest/snapshots/objects";
const msPerDay = 86_400_000;
const groupedInvestments = ["PaymentsToAcquireCapitalExpendituresAndInvestments"];
const metrics = {
  revenue: flowTags.revenue,
  operatingIncome: flowTags.operatingIncome,
  operatingCashFlow: flowTags.operatingCashFlow,
  ordinaryCapex: ["PaymentsToAcquirePropertyPlantAndEquipment"],
  alternateGrossCapex: flowTags.capex.filter((tag) => tag !== "PaymentsToAcquirePropertyPlantAndEquipment"),
  groupedInvestments,
  depreciationDepletionAndAmortization: ["DepreciationDepletionAndAmortization", "DepreciationAndAmortization"],
} as const;
type Metric = keyof typeof metrics;
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const sourceAgent = process.env.SEC_USER_AGENT || "AmberStocks research@amberstocks.com";

function archived(ref: Ref) {
  assert.match(ref.sha256, /^[0-9a-f]{64}$/);
  const bytes = readFileSync(join(root, ref.sha256));
  assert.equal(bytes.length, ref.bytes);
  assert.equal(sha256(bytes), ref.sha256);
  return bytes;
}

function preserve(bytes: Buffer): Ref {
  const ref = { sha256: sha256(bytes), bytes: bytes.length };
  const path = join(root, ref.sha256);
  if (existsSync(path)) archived(ref);
  else writeFileSync(path, bytes, { flag: "wx" });
  return ref;
}

function readRosters(path: string) {
  const bytes = readFileSync(path);
  const receipt = parse<{ detail: Ref }>(bytes);
  return { sha256: sha256(bytes), rosters: parse<Roster[]>(gunzipSync(archived(receipt.detail))) };
}

function leads(rosters: Roster[]) {
  return [...new Set(rosters.flatMap(({ positions }) => positions.flatMap(({ identityStatus, candidates }) =>
    identityStatus === "unique-filed-name" && candidates.length === 1 ? [candidates[0].cik] : [])))].sort();
}

async function capture(cache: string, reg: Registration, rosters: Roster[]) {
  mkdirSync(cache, { recursive: true });
  const download = createResearchEdgarDownload(sourceAgent);
  const lastDecision = rosters.at(-1)!.decisionAt.slice(0, 10);
  const issuers = leads(rosters);

  async function get(path: string) {
    const destination = join(cache, `${basename(path)}${path.includes("companyfacts") ? ".facts" : ""}.gz`);
    if (existsSync(destination)) return gunzipSync(readFileSync(destination));
    const bytes = await download(path);
    const archivedSource = preserve(gzipSync(bytes));
    linkSync(join(root, archivedSource.sha256), destination);
    return bytes;
  }

  async function issuer(cik: string) {
    assert.match(cik, /^\d{10}$/);
    const missing: string[] = [];
    const downloadOptional = async (path: string) => {
      try {
        return await get(path);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("SEC HTTP 404 ")) throw error;
        missing.push(path);
        return null;
      }
    };
    const name = `CIK${cik}.json`;
    const body = await downloadOptional(`/submissions/${name}`);
    const sources: Record<string, Ref> = {};
    if (body) {
      const catalog = parse<FilingCatalog>(body);
      assert.equal(String(catalog.cik).padStart(10, "0"), cik);
      sources[name] = preserve(gzipSync(body));
      for (const { name, filingFrom, filingTo } of catalog.filings.files) {
        if (filingTo < reg.catalogFrom || filingFrom >= lastDecision) continue;
        assert.match(name, new RegExp(`^CIK${cik}-submissions-\\d+\\.json$`));
        const archive = await downloadOptional(`/submissions/${name}`);
        if (archive) sources[name] = preserve(gzipSync(archive));
      }
    }
    const facts = await downloadOptional(`/api/xbrl/companyfacts/${name}`);
    const factsRef = facts ? preserve(gzipSync(facts)) : null;
    return [cik, { sources, facts: factsRef, missing }] as const;
  }

  const results = [];
  for (let index = 0; index < issuers.length; index += 6) {
    results.push(...await Promise.all(issuers.slice(index, index + 6).map(issuer)));
    if (results.length % 24 === 0 || results.length === issuers.length) console.log(`Archived ${results.length}/${issuers.length} issuer sources.`);
  }
  return Object.fromEntries(results);
}

type Intake = Awaited<ReturnType<typeof capture>>;

function financialFields(facts: CompanyFacts | null, filing: OriginalFiling, registration: Registration) {
  const selected = {} as Record<Metric, { tag: string; unit: string; start: string; end: string; value: number }[]>;
  for (const [metric, tags] of Object.entries(metrics) as [Metric, readonly string[]][]) {
    const entries = tags.flatMap((tag) => Object.entries(facts?.facts["us-gaap"]?.[tag]?.units ?? {}).flatMap(([unit, rows]) => {
      if (!/^[A-Z]{3}$/.test(unit)) return [];
      return rows.flatMap(({ accn, start, end, val: value }) => {
        if (accn !== filing.accession || end !== filing.periodEnd || !start || !isDate(start) || !Number.isFinite(value)) return [];
        const days = 1 + (Date.parse(end) - Date.parse(start)) / msPerDay;
        return days >= registration.annualPeriodMinDays && days <= registration.annualPeriodMaxDays
          ? [{ tag, unit, start, end, value }] : [];
      });
    }));
    selected[metric] = [...new Map(entries.map((fact) => [JSON.stringify(fact), fact])).values()];
  }
  return selected;
}

function matched(rows: ReturnType<typeof financialFields>[Metric]) {
  const values = new Set(rows.map(({ unit, start, end, value }) => JSON.stringify([unit, start, end, value])));
  return values.size === 1 ? rows[0] : null;
}

function availability(source: Intake[string], cik: string) {
  const filings = parseOriginalFilings(cik, Object.entries(source.sources).map(([name, ref]) => ({ name, bytes: gunzipSync(archived(ref)) })));
  const facts = source.facts ? parse<CompanyFacts>(gunzipSync(archived(source.facts))) : null;
  if (facts) assert.equal(String(facts.cik).padStart(10, "0"), cik);
  return { filings: filings.filter(({ form }) => form === "10-K"), facts };
}

function annualHistory(source: ReturnType<typeof availability>, session: ExchangeSession, reg: Registration) {
  const allowed = source.filings.filter((filing) => filing.periodEnd <= session.date && filing.filed >= reg.catalogFrom &&
    filingAvailableAt({ accession: filing.accession, publishedAt: filing.filed, acceptedAt: filing.acceptedAt }, session))
    .sort((a, b) => Date.parse(a.acceptedAt) - Date.parse(b.acceptedAt) || a.accession.localeCompare(b.accession));
  const periods = new Map<string, OriginalFiling>();
  for (const filing of allowed) if (!periods.has(filing.periodEnd)) periods.set(filing.periodEnd, filing);
  const annuals = [...periods.values()].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd)).slice(-reg.minimumAnnualPeriods)
    .map((filing) => ({ filing, financials: financialFields(source.facts, filing, reg) }));
  const latest = annuals.at(-1);
  const fresh = latest && (Date.parse(session.date) - Date.parse(latest.filing.periodEnd)) / msPerDay <= reg.maximumAnnualAgeDays;
  const consecutive = !!fresh && annuals.length === reg.minimumAnnualPeriods && annuals.every(({ filing }, i) => {
    if (i === 0) return true;
    const days = (Date.parse(filing.periodEnd) - Date.parse(annuals[i - 1].filing.periodEnd)) / msPerDay;
    return days >= reg.annualPeriodMinDays && days <= reg.annualPeriodMaxDays;
  });
  const margins = annuals.map(({ financials }) => {
    const revenue = matched(financials.revenue);
    const income = matched(financials.operatingIncome);
    if (!revenue || !income || !(revenue.value > 0) || revenue.unit !== income.unit || revenue.start !== income.start) return null;
    return { unit: revenue.unit, margin: income.value / revenue.value };
  });
  const completeMargins = consecutive && margins.every((row) => row !== null) && new Set(margins.map((row) => row?.unit)).size === 1;
  const ordinaryCapex = annuals.map(({ financials }) => matched(financials.ordinaryCapex));
  const completeOrdinaryCapex = consecutive && ordinaryCapex.every((row) => row !== null && row.value >= 0) &&
    new Set(ordinaryCapex.map((row) => row?.unit)).size === 1;
  return { hasCompanyFacts: source.facts !== null, freshLatestAnnual: !!fresh, consecutive, completeMargins, completeOrdinaryCapex,
    completeJoint: completeMargins && completeOrdinaryCapex && margins[0]?.unit === ordinaryCapex[0]?.unit &&
      annuals.every(({ financials }, index) => matched(financials.revenue)?.start === ordinaryCapex[index]?.start),
    annuals };
}

function freeze(intake: Intake, rosters: Roster[], registration: Registration) {
  assert.deepEqual(Object.keys(intake).sort(), leads(rosters));
  const originals = new Map(Object.entries(intake).map(([cik, source]) => [cik, availability(source, cik)]));
  return rosters.map(({ decisionAt, positions }) => {
    const session = { date: decisionAt.slice(0, 10), closeAt: decisionAt };
    const issuers = new Map<string, Candidate>();
    for (const { identityStatus, candidates } of positions) {
      if (identityStatus !== "unique-filed-name") continue;
      assert.equal(candidates.length, 1);
      issuers.set(candidates[0].cik, candidates[0]);
    }
    const histories = [...issuers.values()].map((issuer) => ({ issuer,
      ...annualHistory(originals.get(issuer.cik)!, session, registration) }));
    return { decisionAt, histories };
  });
}

const [mode, registrationPath, identityPath, input, output] = process.argv.slice(2);
if (!["capture", "freeze"].includes(mode) || !output || process.argv.length !== 7 || existsSync(output)) {
  throw new Error("Use valuation-research-cyclical-filings.ts capture|freeze REGISTRATION IDENTITY_RECEIPT CACHE_OR_INTAKE NEW_RECEIPT.");
}
const registrationBytes = readFileSync(registrationPath);
const reg = parse<Registration>(registrationBytes);
assert.equal(reg.schemaVersion, 1);
const identity = readRosters(identityPath);
const scope = { registrationSha256: sha256(registrationBytes), identityReceiptSha256: identity.sha256 };
const code = [import.meta.url, new URL("./valuation-research-actuals.ts", import.meta.url), new URL("./valuation-research-sec.ts", import.meta.url),
  new URL("./valuation-research-sec-checkpoints.ts", import.meta.url), new URL("./valuation-research-time.ts", import.meta.url)];
const sourceCodeSha256 = Object.fromEntries(code.map((url) => [basename(fileURLToPath(url)), sha256(readFileSync(fileURLToPath(url)))]));

if (mode === "capture") {
  const sources = await capture(input, reg, identity.rosters);
  const detail = preserve(gzipSync(JSON.stringify(sources)));
  writeFileSync(output, JSON.stringify({ schemaVersion: 1, mode, ...scope, sourceCodeSha256,
    issuers: Object.keys(sources).length, incomplete: Object.entries(sources).filter(([, source]) => source.missing.length)
      .map(([issuer, source]) => ({ issuer, missing: source.missing })), detail }, null, 2) + "\n", { flag: "wx" });
} else {
  const intakeBytes = readFileSync(input);
  const record = parse<typeof scope & { detail: Ref }>(intakeBytes);
  assert.equal(record.registrationSha256, scope.registrationSha256);
  assert.equal(record.identityReceiptSha256, scope.identityReceiptSha256);
  const histories = freeze(parse<Intake>(gunzipSync(archived(record.detail))), identity.rosters, reg);
  const formations = histories.map(({ decisionAt, histories }) => {
    const count = (members: typeof histories) => ({
      distinctIssuers: members.length,
      freshOriginalAnnual: members.filter(({ freshLatestAnnual }) => freshLatestAnnual).length,
      consecutiveOriginalAnnuals: members.filter(({ consecutive }) => consecutive).length,
      sameContextMargins: members.filter(({ completeMargins }) => completeMargins).length,
      ordinaryGrossCapex: members.filter(({ completeOrdinaryCapex }) => completeOrdinaryCapex).length,
      pairedMarginsAndOrdinaryGrossCapex: members.filter(({ completeJoint }) => completeJoint).length,
    });
    return { decisionAt, overall: count(histories), byDatedSic: Object.fromEntries([...Map.groupBy(histories, ({ issuer }) => issuer.sic)]
      .sort(([a], [b]) => a - b).map(([sic, members]) => [sic, count(members)])) };
  });
  const detail = preserve(gzipSync(JSON.stringify(histories)));
  writeFileSync(output, JSON.stringify({ schemaVersion: 1, mode, ...scope, sourceCodeSha256,
    intakeReceiptSha256: sha256(intakeBytes), formations, detail }, null, 2) + "\n", { flag: "wx" });
}
