import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseOriginalFilings } from "./valuation-research-actuals.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { createResearchEdgarDownload } from "./valuation-research-sec-checkpoints.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { filedProfitability, publicProfitabilityTags } from "./valuation-research-profitability.ts";
import { publicProfitabilityAnnual, publicProfitabilityPolicy, profitabilityRegistration,
  type ProfitabilityBasis } from "./valuation-research-public-profitability.ts";
import {
  companyFactsAtDecision, datedResearchBusinessFacts, isSecValuationTag, reconstructSecFinancials, scopeCompanyFactsToFormation, type SecSubmission,
} from "./valuation-research-sec.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";

type Issuer = { size: "large" | "mid" | "small"; securityId: string; cik: string; ticker: string; exchange: string; sic: number | null;
  disposition: string; catalog: { sha256: string; observedAt: string } | null };
type FactPin = { source: string; observedAt: string; originalSha256: string; scopedSha256: string; profitabilityRegistrationSha256?: string };
type Focus = { end: string; accn: string; fy?: number; fp?: string };
type ScopedFacts = { facts: Record<string, Record<string, { units: Record<string, Focus[]> }>> };
type Financials = NonNullable<ReturnType<typeof reconstructSecFinancials>>;
type Inputs = {
  annuals: Financials["annuals"];
  businessFacts: ReturnType<typeof datedResearchBusinessFacts>;
  filing: Financials["latest"];
  commonShareCountLead: Financials["balanceEvidence"]["commonShares"] | null;
};

const [sources, mode, output, quoteCutoff = "2026-11-30"] = process.argv.slice(2);
assert.ok(sources && output && (mode === "collect" || mode === "replay"),
  "Supply the private public-evidence directory, collect or replay, a fresh ledger path and the decision date.");
const receiptBytes = readFileSync(join(sources, "catalog-intake.json"));
const receipt = JSON.parse(receiptBytes.toString("utf8")) as { intakeSha256: string; outputLedgerSha256: string };
const identityBytes = readFileSync(join(sources, "identity-intake.json"));
const identity = JSON.parse(identityBytes.toString("utf8")) as {
  decisionClose: string; quarter?: string; funds: { acceptedAt: string }[];
};
assert.equal(receipt.intakeSha256, sha256(identityBytes));
const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const decision = calendar.session(quoteCutoff);
const profitability = publicProfitabilityPolicy(decision);
const clock = Date.parse(decision.closeAt);
const calendarYearFloor = `${Number(quoteCutoff.slice(0, 4)) - 4}-09-01`;
assert.ok(clock <= Date.parse(identity.decisionClose) && identity.funds.every(({ acceptedAt }) => Date.parse(acceptedAt) < clock),
  "The pinned holdings schedules must precede the requested close, which must be in scope for this roster.");
assert.ok(Date.now() > clock, "The research decision session has not closed.");
const ledger = readFileSync(join(sources, "cat-ledger.json"));
assert.equal(sha256(ledger), receipt.outputLedgerSha256);
const candidates = (JSON.parse(ledger.toString("utf8")) as Issuer[]).filter(
  ({ disposition }) => disposition === "operating-history-candidate");
const byIssuer = Map.groupBy(candidates, ({ cik }) => cik);
const folders = join(sources, quoteCutoff === "2026-11-30" ? "financial-rehearsal" : `financial-as-of-${quoteCutoff}`);
mkdirSync(folders, { recursive: true });
const download = createResearchEdgarDownload(process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com");
const entries = [...byIssuer].sort(([left], [right]) => left.localeCompare(right));

function exactHeaders(source: ScopedFacts, catalog: ReturnType<typeof parseOriginalFilings>, issuer: Issuer) {
  const byAccession = new Map(catalog.map((row) => [row.accession, row]));
  const focuses = new Map<string, Set<string>>();
  for (const taxonomy of Object.values(source.facts)) {
    for (const [name, tag] of Object.entries(taxonomy)) {
      if (!isSecValuationTag(name)) continue;
      for (const series of Object.values(tag.units)) {
        for (const fact of series) {
          if (!fact.fp || !Number.isInteger(fact.fy) || !/^(FY|Q[123])$/.test(fact.fp) ||
              fact.end !== byAccession.get(fact.accn)?.periodEnd) continue;
          const keys = focuses.get(fact.accn) ?? new Set<string>();
          keys.add(`${fact.fy}/${fact.fp}`);
          focuses.set(fact.accn, keys);
        }
      }
    }
  }
  return catalog.flatMap((filing): SecSubmission[] => {
    const focus = focuses.get(filing.accession);
    if (focus?.size !== 1) return [];
    const [year, fiscalPeriod] = [...focus][0].split("/") as [string, SecSubmission["fiscalPeriod"]];
    if ((fiscalPeriod === "FY") !== (filing.form === "10-K")) return [];
    return [{ ...filing, archive: filing.source, cik: issuer.cik, name: issuer.ticker, fiscalPeriod, fiscalYear: Number(year),
      sic: issuer.sic ?? 0, publishedAt: filing.filed > filing.acceptedAt.slice(0, 10) ? filing.filed : undefined }];
  });
}

const results = new Map<string, {
  status: string; source: FactPin | null; annuals: number; lastPeriod: string | null; lastAccession?: string; inputs?: Inputs;
  profitabilityBasis?: ProfitabilityBasis;
}>();
let suspended = false;
async function assess(issuer: Issuer) {
  const { cik } = issuer;
  const name = `CIK${cik}.json`;
  const endpoint = "/api/xbrl/companyfacts/" + name;
  const source = "https://data.sec.gov" + endpoint;
  const catalogRaw = gunzipSync(readFileSync(join(sources, "issuer-catalogs", name + ".gz")));
  assert.equal(sha256(catalogRaw), issuer.catalog?.sha256, cik);
  const catalog = parseOriginalFilings(cik, [{ name, bytes: catalogRaw }]).filter((filing) =>
    filing.periodEnd >= calendarYearFloor && filing.periodEnd <= quoteCutoff &&
    filingAvailableAt({ acceptedAt: filing.acceptedAt,
      publishedAt: filing.filed > filing.acceptedAt.slice(0, 10) ? filing.filed : undefined, accession: filing.accession }, decision))
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd) || b.acceptedAt.localeCompare(a.acceptedAt));
  const latest = catalog[0];
  if (!latest) {
    results.set(cik, { status: "no-filing-before-rehearsal-close", source: null, annuals: 0, lastPeriod: null });
    return;
  }
  const dataPath = join(folders, name + ".gz");
  const pinPath = join(folders, name + ".pin");
  let pin: FactPin;
  let scoped: Buffer;
  if (existsSync(pinPath)) {
    pin = JSON.parse(readFileSync(pinPath, "utf8")) as FactPin;
    scoped = readFileSync(dataPath);
    assert.ok(/^[a-f0-9]{64}$/.test(pin.originalSha256) && Number.isFinite(Date.parse(pin.observedAt)));
    assert.equal(pin.source, source, cik);
    assert.equal(pin.scopedSha256, sha256(scoped), cik);
  } else {
    if (mode === "replay") return;
    let raw: Buffer;
    try {
      raw = await download(endpoint);
    } catch (error) {
      if (/EDGAR (throttled|denied access)|SEC HTTP (403|429)\b/.test((error as Error).message)) suspended = true;
      results.set(cik, { status: "company-facts-unavailable", source: null, annuals: 0, lastPeriod: null });
      console.error(`${cik} ${(error as Error).message}`);
      return;
    }
    scoped = scopeCompanyFactsToFormation(gzipSync(raw), cik, new Set(catalog.map(({ accession }) => accession)), quoteCutoff,
      profitability ? publicProfitabilityTags : []);
    pin = { source, observedAt: new Date().toISOString(), originalSha256: sha256(raw), scopedSha256: sha256(scoped),
      ...(profitability ? { profitabilityRegistrationSha256: profitability.sha256 } : {}) };
    writeFileSync(dataPath, scoped);
    writeFileSync(pinPath, JSON.stringify(pin) + "\n", { flag: "wx" });
  }
  const document = JSON.parse(gunzipSync(scoped).toString("utf8")) as ScopedFacts;
  const headers = exactHeaders(document, catalog, issuer);
  const facts = companyFactsAtDecision(dataPath, cik, headers, decision).facts;
  const financials = reconstructSecFinancials(facts, headers);
  const completeAnnuals = financials?.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length ?? 0;
  const period = financials?.annuals.at(-1) ?? null;
  let status = "operating-financial-inputs-available";
  if (!financials || financials.latest.accession !== latest.accession) status = "latest-period-focus-unverified";
  else if (completeAnnuals < 3) status = "fewer-than-three-reconciled-annuals";
  else if (period?.periodEndDate !== financials.latest.periodEnd) status = "latest-filing-cash-inputs-incomplete";
  const businessFacts = financials ? datedResearchBusinessFacts(financials) : null;
  if (status === "operating-financial-inputs-available" && businessFacts &&
    classifyDatedValuationBusiness({ sector: "", sic: issuer.sic ?? undefined, businessFacts }).route !== "operating") {
    status = "non-operating-route-on-filed-balance";
  }
  const inputs = status === "operating-financial-inputs-available" && financials && businessFacts ? {
    annuals: financials.annuals, businessFacts, filing: financials.latest,
    commonShareCountLead: financials.balanceEvidence.commonShares ?? null,
  } : undefined;
  const profitabilityBasis: ProfitabilityBasis | undefined = profitability && inputs ? (() => {
    if (pin.profitabilityRegistrationSha256 !== profitability.sha256) return { status: "missing-profitability-facts" };
    const annual = publicProfitabilityAnnual(catalogRaw, cik, decision);
    if (!annual) return { status: "no-eligible-original-annual" };
    const scopedGaap = (document.facts["us-gaap"] ?? {}) as Parameters<typeof filedProfitability>[0];
    const { cashStatementCandidate, operatingCashProxy } = filedProfitability(scopedGaap, annual.accession, annual.periodEnd);
    if (cashStatementCandidate === null || operatingCashProxy === null) return { status: "incomplete-filed-profitability" };
    return { status: "paired", candidate: cashStatementCandidate, proxy: operatingCashProxy, accession: annual.accession,
      fiscalEnd: annual.periodEnd, acceptedAt: annual.acceptedAt, catalogSha256: issuer.catalog!.sha256,
      companyFactsSha256: pin.originalSha256, scopedFactsSha256: pin.scopedSha256 };
  })() : undefined;
  results.set(cik, { status, source: pin, annuals: completeAnnuals, lastPeriod: period?.periodEndDate ?? null,
    lastAccession: financials?.latest.accession, inputs, ...(profitabilityBasis ? { profitabilityBasis } : {}) });
}

let next = 0;
await Promise.all(Array.from({ length: 10 }, async () => {
  while (next < entries.length) await assess(entries[next++][1][0]);
}));
if (suspended) throw new Error("EDGAR suspended financial collection. The next attempt can reuse previously archived facts.");
const rows = candidates.map(({ size, cik, ticker, exchange, securityId }) => ({
  size, cik, ticker, exchange, securityId, evidence: results.get(cik) ?? null,
}));
const bytes = Buffer.from(JSON.stringify(rows, null, 2) + "\n");
writeFileSync(output, bytes, { flag: "wx" });
console.log(JSON.stringify({
  schemaVersion: 1, mode: "Rehearsal of public operating inputs using the original filing cutoff.",
  decision, catalogReceiptSha256: sha256(receiptBytes), outputLedgerSha256: sha256(bytes),
  ...(profitability ? { [profitabilityRegistration]: profitability.sha256 } : {}),
  ...(identity.quarter ? { formationQuarter: identity.quarter, formationDecisionClose: identity.decisionClose } : {}),
  distinctRequestedIssuers: entries.length,
  coverage: Object.fromEntries([...Map.groupBy(rows, ({ size }) => size)].map(([size, group]) => {
    const ready = group.filter(({ evidence }) => evidence?.status === "operating-financial-inputs-available");
    return [size, {
      securitiesExamined: group.length,
      distinctIssuersWithFinancialInputs: new Set(ready.map(({ cik }) => cik)).size,
      distinctIssuersWithIssuerShareCountLead: new Set(ready.filter(({ evidence }) =>
        (evidence?.inputs?.commonShareCountLead?.value ?? 0) > 0).map(({ cik }) => cik)).size,
      status: Object.fromEntries([...Map.groupBy(group, ({ evidence }) => evidence?.status ?? "company-facts-unavailable")]
        .sort(([a], [b]) => a.localeCompare(b)).map(([reason, items]) => [reason, items.length])),
    }];
  })),
  scope: "SEC tag and fiscal-period reconciliation before pricing. Traded share basis and the registered decision close still control a live valuation.",
}, null, 2));
