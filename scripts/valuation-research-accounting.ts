import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { exchangeDate } from "../src/lib/market-price.ts";
import { parseOriginalFilings, type Horizon, type OriginalFiling } from "./valuation-research-actuals.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { filingAvailableAt, isDate } from "./valuation-research-time.ts";

type Fact = { accn: string; start?: string; end: string; val: number };
type TaggedFact = Fact & { tag: string };
type Facts = { cik: string | number; facts: { "us-gaap"?: Record<string, { units: { USD?: Fact[] } }> } };
type Forecast = { horizon: Horizon; forecastRevenue: number | null; persistenceRevenue: number | null; normalizedRevenue: number | null;
  forecastCash: number | null; persistenceCash: number | null; normalizedCash: number | null };
type Outcome = { horizon: Horizon; target?: OriginalFiling; facts?: { revenue?: TaggedFact[]; operatingCashFlow?: TaggedFact[] };
  revenue?: number | null; cashFlowPerFormationShare?: number | null; actualSharesInFormationUnits?: number | null };
type ScoreRow = { securityId: string; issuerId: string | null; route: string | null; ticker: string | null;
  anchor: { revenue: number; revenuePerShare: number | null } | null; paths: Forecast[]; actuals: Outcome[] };
type Score = { decisionDate: string; forecastSha256: string; factSha256: Record<string, string>;
  filingSha256: Record<string, string>; rows: ScoreRow[] };
type Course = { formation: string; receipt: string; receiptSha256: string; scoreSha256: string;
  revenue: { distinctIssuers: number }; cashFlowPerShare: { distinctIssuers: number } };
type StageSource = { decisionAt: string };
type Marker = { filing: OriginalFiling; facts: TaggedFact[] };
type Errors = { incumbent: number; persistence: number; normalized: number };
const research = "research/valuation";
const store = ".valuation-backtest/snapshots/objects";
const dayMs = 86_400_000;
const markerTags = {
  lease842: ["OperatingLeaseRightOfUseAsset", "OperatingLeaseLiabilityCurrent", "OperatingLeaseLiabilityNoncurrent"],
  revenue606: ["RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax"],
  equity201601: ["EquitySecuritiesFvNi", "EquitySecuritiesFvNiRealizedGainLoss", "EquitySecuritiesFvNiUnrealizedGainLoss"],
  legacyTax201609: ["ExcessTaxBenefitFromShareBasedCompensationFinancingActivities"],
} as const;
const taxOldOp = "ExcessTaxBenefitFromShareBasedCompensationOperatingActivities";
const operatingCashTags = ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"];
const consolidatedRevenueTags = ["Revenues", "SalesRevenueNet", "OperatingRevenues", "RegulatedAndUnregulatedOperatingRevenue"];
const names = Object.keys(markerTags) as (keyof typeof markerTags)[];
const usefulTags = new Set([...Object.values(markerTags).flat(), taxOldOp, ...operatingCashTags, ...consolidatedRevenueTags]);
const comparisonMethods = ["incumbent", "persistence", "normalized"] as const;
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const samePeriod = (a: Fact, b: Fact) => a.start === b.start && a.end === b.end;
const time = (value: string) => Date.parse(value);
function validObject(digest: string) {
  assert.match(digest, /^[a-f\d]{64}$/);
  const bytes = readFileSync(join(store, digest));
  assert.equal(sha256(bytes), digest);
  return bytes;
}

function markerFor(filing: OriginalFiling, byAccession: Map<string, TaggedFact[]>, tags: readonly string[]) {
  return (byAccession.get(filing.accession) ?? []).filter(({ tag, end, val }) =>
    tags.includes(tag) && end === filing.periodEnd && val !== 0);
}

function reportingEvidence(cik: string, raw: Buffer, catalogRecords: Parameters<typeof parseOriginalFilings>[1]) {
  const doc = parse<Facts>(gunzipSync(raw));
  assert.equal(String(doc.cik).padStart(10, "0"), cik);
  const filings = parseOriginalFilings(cik, catalogRecords).sort((a, b) =>
    time(a.acceptedAt) - time(b.acceptedAt) || a.accession.localeCompare(b.accession));
  const filingByAccession = new Map(filings.map((filing) => [filing.accession, filing]));
  const facts = [...usefulTags].flatMap((tag) => (doc.facts["us-gaap"]?.[tag]?.units.USD ?? []).flatMap((fact) =>
    filingByAccession.has(fact.accn) && (!fact.start || isDate(fact.start)) && isDate(fact.end) && Number.isFinite(fact.val) ?
      [{ accn: fact.accn, start: fact.start, end: fact.end, val: fact.val, tag }] : []));
  const byAccession = Map.groupBy(facts, (fact) => fact.accn);
  const byFieldAndPeriod = Map.groupBy(facts, ({ tag, start, end }) => `${tag}/${start ?? "instant"}/${end}`);
  const markers = Object.fromEntries(names.map((name) => [name, filings.flatMap((filing) => {
    const observed = markerFor(filing, byAccession, markerTags[name]);
    return observed.length ? [{ filing, facts: observed }] : [];
  })])) as Record<keyof typeof markerTags, Marker[]>;
  return { filings: filingByAccession, byAccession, byFieldAndPeriod, markers };
}

type Evidence = ReturnType<typeof reportingEvidence>;

function firstComparable(evidence: Evidence, original: TaggedFact, tags: readonly string[]) {
  const origin = evidence.filings.get(original.accn);
  if (!origin) return null;
  const possibilities = tags.flatMap((tag) => evidence.byFieldAndPeriod.get(`${tag}/${original.start ?? "instant"}/${original.end}`) ?? [])
    .flatMap((candidate) => {
      const filing = evidence.filings.get(candidate.accn);
      if (!filing || filing.form !== origin.form) return [];
      const fiscalInterval = (time(filing.periodEnd) - time(origin.periodEnd)) / dayMs;
      const publicInterval = (time(filing.acceptedAt) - time(origin.acceptedAt)) / dayMs;
      return fiscalInterval >= 330 && fiscalInterval <= 400 && publicInterval > 0 && publicInterval <= 500 ? [{ filing, candidate }] : [];
    });
  if (!possibilities.length) return null;
  possibilities.sort((a, b) => time(a.filing.acceptedAt) - time(b.filing.acceptedAt) || a.filing.accession.localeCompare(b.filing.accession));
  const first = possibilities[0];
  return possibilities.filter(({ filing }) => filing.accession === first.filing.accession).every(({ candidate }) =>
    candidate.val === first.candidate.val) ? first : null;
}

function carriedTax(evidence: Evidence, original: TaggedFact) {
  const old = evidence.byAccession.get(original.accn) ?? [];
  const op = old.filter((fact) => fact.tag === taxOldOp && samePeriod(original, fact));
  const financing = old.filter((fact) => markerTags.legacyTax201609.some((tag) => tag === fact.tag) && samePeriod(original, fact));
  if (!op.length || !financing.length || !(financing[0].val > 0) ||
      [...op, ...financing].some(({ val }) => Math.abs(val) !== financing[0].val)) return null;
  return { benefit: financing[0].val, financing: financing[0], operating: op[0] };
}

function comparativeLeads(evidence: Evidence, actual: Outcome) {
  const legs = actual.facts?.revenue ?? [];
  const revenue = legs.flatMap((fact) => {
    if (markerTags.revenue606.some((tag) => tag === fact.tag)) return [];
    const next = firstComparable(evidence, fact, markerTags.revenue606);
    const origin = evidence.filings.get(fact.accn);
    if (!next || !origin) return [];
    const otherTopLines = (evidence.byAccession.get(next.filing.accession) ?? []).filter((item) =>
      consolidatedRevenueTags.includes(item.tag) && samePeriod(item, fact));
    const narrowerOrDifferentScope = otherTopLines.some((item) => item.val !== next.candidate.val);
    const earlierMarker = evidence.markers.revenue606.some(({ filing }) => time(filing.acceptedAt) <= time(origin.acceptedAt));
    const review = narrowerOrDifferentScope ? "different-consolidated-tag-value" : earlierMarker ? "existing-606-marker" : "transition-lead";
    return [{ original: fact, later: next, otherTopLines, deltaUsd: next.candidate.val - fact.val, review }];
  });
  const cashLegs = actual.facts?.operatingCashFlow ?? [];
  const tax = cashLegs.flatMap((fact) => {
    const prior = carriedTax(evidence, fact);
    if (!prior) return [];
    const next = firstComparable(evidence, fact, [fact.tag]);
    if (!next || (evidence.byAccession.get(next.filing.accession) ?? []).some((item) =>
      markerTags.legacyTax201609.some((tag) => tag === item.tag) && samePeriod(item, fact) && item.val !== 0)) return [];
    const deltaUsd = next.candidate.val - fact.val;
    if (Math.abs(deltaUsd - prior.benefit) > 1) return [];
    return [{ original: fact, ...prior, later: next, deltaUsd }];
  });
  return { revenue, revenueLegCount: legs.length, tax, cashLegCount: cashLegs.length,
    allRevenueLegsWithTechnicalLead: !!legs.length && revenue.filter(({ review }) => review === "transition-lead").length === legs.length,
    allCashLegsWithExactTaxMatch: !!cashLegs.length && tax.length === cashLegs.length };
}

function classify(markers: Evidence["markers"], decisionAt: string, date: string, actual: OriginalFiling) {
  return Object.fromEntries(names.map((name) => {
    const history = markers[name];
    const formation = history.find(({ filing }) => {
      const publishedAt = filing.filed > exchangeDate(time(filing.acceptedAt)) ? filing.filed : undefined;
      return filingAvailableAt({ accession: filing.accession, acceptedAt: filing.acceptedAt, publishedAt }, { date, closeAt: decisionAt });
    });
    const observed = history.find(({ filing }) => time(filing.acceptedAt) <= time(actual.acceptedAt) && filing.periodEnd <= actual.periodEnd);
    const state = formation ? "attested-at-formation" : observed ? "first-attested-by-target" : "unattested-through-target";
    return [name, { state, marker: formation ?? observed ?? null }];
  })) as Record<keyof typeof markerTags, { state: string; marker: Marker | null }>;
}

function errors(row: ScoreRow, path: Forecast, actual: Outcome) {
  const check = (values: (number | null | undefined)[], observed: number | null | undefined, scale: number | null | undefined): Errors | null => {
    if (observed == null || !(scale && scale > 0) || values.some((x) => x == null)) return null;
    const [incumbent, persistence, normalized] = values.map((value) => 100 * (value! - observed) / scale);
    return { incumbent, persistence, normalized };
  };
  return { revenue: check([path.forecastRevenue, path.persistenceRevenue, path.normalizedRevenue], actual.revenue, row.anchor?.revenue),
    cash: check([path.forecastCash, path.persistenceCash, path.normalizedCash], actual.cashFlowPerFormationShare, row.anchor?.revenuePerShare) };
}

function describe(rows: (Errors | null)[]) {
  const cases = rows.filter((row): row is Errors => row !== null);
  return { pairs: cases.length, error: Object.fromEntries(comparisonMethods.map((name) => {
    const errors = cases.map((item) => item[name]);
    const abs = errors.map(Math.abs).sort((a, b) => a - b);
    const signed = errors.toSorted((a, b) => a - b);
    const middle = Math.floor(errors.length / 2);
    return [name, errors.length ? { mae: abs.reduce((sum, value) => sum + value, 0) / errors.length,
      p90: abs[Math.ceil(abs.length * 0.9) - 1], medianSigned: signed.length % 2 ? signed[middle] :
        (signed[middle - 1] + signed[middle]) / 2 } : null];
  })) };
}

const [output, ...sources] = process.argv.slice(2);
if (!output || !sources.length || existsSync(output)) throw new Error("Use valuation-research-accounting.ts NEW_RECEIPT ARCHIVE_SOURCE_DIRECTORIES...");
const floorBytes = readFileSync(join(research, "formation-floor-receipt.json"));
const inputBytes = readFileSync(join(research, "reinvestment-input-receipt.json"));
const floor = parse<{ formations: Course[] }>(floorBytes);
const stages = parse<{ formations: StageSource[] }>(inputBytes).formations;
const evidenceCache = new Map<string, Evidence>();
const catalogStates = new Map<string, Map<string, string[]>>();
const hashCache = new Map<string, string>();
const missingSources = new Set<string>();
function locate(filename: string, expected: string) {
  for (const dir of sources) {
    const path = join(dir, filename);
    if (!existsSync(path)) continue;
    if (hashCache.has(path) && hashCache.get(path) !== expected) continue;
    const bytes = readFileSync(path);
    const digest = sha256(bytes);
    hashCache.set(path, digest);
    if (digest === expected) return bytes;
  }
  missingSources.add(`${filename}/${expected}`);
  return null;
}
function evidenceFor(cik: string, score: Score) {
  const key = score.forecastSha256;
  if (!catalogStates.has(key)) catalogStates.set(key, Map.groupBy(Object.keys(score.filingSha256).sort(), (name) => name.slice(3, 13)));
  const catalogs = catalogStates.get(key)!.get(cik) ?? [];
  const hash = score.factSha256[cik];
  if (!hash || !catalogs.length) return null;
  const cacheKey = hash + "/" + catalogs.map((file) => score.filingSha256[file]).join("/");
  const existing = evidenceCache.get(cacheKey);
  if (existing) return existing;
  const raw = locate(`CIK${cik}.json.gz`, hash);
  const records = catalogs.flatMap((name) => {
    const bytes = locate(name, score.filingSha256[name]);
    return bytes ? [{ name, bytes }] : [];
  });
  if (!raw || records.length !== catalogs.length) return null;
  const evidence = reportingEvidence(cik, raw, records);
  evidenceCache.set(cacheKey, evidence);
  return evidence;
}

const cohorts = floor.formations.map((course, index) => {
  const { formation } = course;
  const prior = readFileSync(join(research, course.receipt));
  assert.equal(sha256(prior), course.receiptSha256);
  const score = parse<Score>(validObject(course.scoreSha256));
  assert.equal(score.decisionDate, formation);
  assert.equal(score.forecastSha256, parse<{ forecastSha256: string }>(prior).forecastSha256);
  const decisionAt = stages[index].decisionAt;
  assert.equal(decisionAt.slice(0, 10), formation);
  const cases = score.rows.flatMap((row) => {
    if (!row.issuerId || row.route !== "operating" || !row.anchor) return [];
    const comparable = row.paths.flatMap((path) => {
      const actual = row.actuals.find(({ horizon }) => horizon === path.horizon);
      if (!actual?.target) return [];
      const loss = errors(row, path, actual);
      return loss.revenue || loss.cash ? [{ actual, loss, year: path.horizon }] : [];
    });
    if (!comparable.length) return [];
    assert.match(row.issuerId, /^\d{10}$/);
    const source = evidenceFor(row.issuerId, score);
    return comparable.map(({ actual, loss, year }) => {
      const target = actual.target!;
      const linked = source?.filings.get(target.accession);
      assert.ok(time(target.acceptedAt) > time(decisionAt));
      if (linked) assert.equal(linked.acceptedAt, target.acceptedAt);
      const states = source && linked ? classify(source.markers, decisionAt, formation, target) : null;
      const leads = source && linked ? comparativeLeads(source, actual) : null;
      return { issuerId: row.issuerId, ticker: row.ticker, securityId: row.securityId, year, target, loss, states, leads };
    });
  });
  assert.equal(cases.filter(({ year, loss }) => year === 5 && loss.revenue).length, course.revenue.distinctIssuers);
  assert.equal(cases.filter(({ year, loss }) => year === 5 && loss.cash).length, course.cashFlowPerShare.distinctIssuers);
  return { formation, scoreSha256: course.scoreSha256, cases };
});
type Case = typeof cohorts[number]["cases"][number];
function summarize(cases: Case[]) {
  return [1, 3, 5].map((year) => {
    const rows = cases.filter(({ year: y }) => y === year);
    const splits = Object.fromEntries(names.map((name) => [name, Object.fromEntries([...Map.groupBy(rows, ({ states }) =>
      states?.[name].state ?? "source-not-linked")].map(([key, subset]) => [key, {
      issuerFormations: subset.length, revenue: describe(subset.map(({ loss }) => loss.revenue)), cash: describe(subset.map(({ loss }) => loss.cash)),
    }]))]));
    return { year, issuerFormations: rows.length, allSourceContextsLinked: rows.filter(({ states }) => states).length,
      revenueTagScopeConflicts: rows.filter(({ leads }) => leads?.revenue.some(({ review }) => review === "different-consolidated-tag-value")).length,
      laterComparativesWithExisting606Marker: rows.filter(({ leads }) => leads?.revenue.some(({ review }) => review === "existing-606-marker")).length,
      exactPeriodRevenueLeads: rows.filter(({ leads }) => leads?.revenue.some(({ review }) => review === "transition-lead")).length,
      completeRevenueLeadSets: rows.filter(({ leads }) => leads?.allRevenueLegsWithTechnicalLead).length,
      exactPeriodTaxMatches: rows.filter(({ leads }) => leads?.tax.length).length,
      completeTaxMatchSets: rows.filter(({ leads }) => leads?.allCashLegsWithExactTaxMatch).length,
      splits };
  });
}

const data = gzipSync(JSON.stringify(cohorts) + "\n");
const digest = sha256(data);
if (existsSync(join(store, digest))) validObject(digest);
else writeFileSync(join(store, digest), data, { flag: "wx" });
const report = { schemaVersion: 1, mode: "dated-accounting-disclosure-and-comparative-revision-audit",
  formationFloorSha256: sha256(floorBytes), formationInputsSha256: sha256(inputBytes), runtime: process.version,
  sourceSha256: Object.fromEntries(["valuation-research-accounting.ts", "valuation-research-actuals.ts", "valuation-research-time.ts",
    "../src/lib/market-price.ts"].map((file) =>
    [file, sha256(readFileSync(new URL(file, import.meta.url)))])),
  policy: {
    basis: "Presence of a nonzero selected USD tag in a 10-K or 10-Q at its own current period end. Positive markers identify dated disclosure, not authoritative adoption dates. The 2016-09 screen uses explicitly legacy financing presentation evidence. Absence leaves the basis unattested. A marker must be available by formation or by the applicable first-report target to enter a comparison group.",
    scope: "ASC 606 primarily affects revenue, ASC 842 requires lease liability and cash-classification review, ASU 2016-01 relates to net income and equity, and ASU 2016-09 can change operating cash classification. Gross operating revenue and cash scores are descriptive context for the noncash standards.",
    comparison: "Use the original archived common-pair forecasts, outcomes and formation scale. A candidate comparative is a later original filing of the same type, with an exact match on duration endpoints, around one fiscal year later. Withhold a revenue transition lead if the filing has a competing consolidated value or the issuer already had a current-period Topic 606 marker. A tax match requires a legacy operating and financing entry of the same magnitude and a later CFO change equal to the former positive financing benefit, within one dollar. All technical confirmations still require scope and note review before any label changes.",
  },
  detail: { sha256: digest, bytes: data.length }, missingSources: [...missingSources].sort(),
  formations: cohorts.map(({ formation, scoreSha256, cases }) => ({ formation, scoreSha256,
    horizons: summarize(cases).map(({ splits, ...counts }) => ({ ...counts, basisCounts: Object.fromEntries(Object.entries(splits)
      .map(([standard, states]) => [standard, Object.fromEntries(Object.entries(states).map(([state, { issuerFormations }]) =>
        [state, issuerFormations]))])) })) })),
  blocks: [cohorts.slice(0, 4), cohorts.slice(4)].map((block) => ({ from: block[0].formation, to: block.at(-1)!.formation,
    horizons: summarize(block.flatMap(({ cases }) => cases)) })) };
writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
