import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { buildScenarioBasis, computeScenarioProjection, type AnnualFinancials, type ScenarioAssumptions } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { captureEngine, sha256 } from "./valuation-research-engine-archive.ts";

const root = "research/valuation";
const objects = ".valuation-backtest/snapshots/objects";
const horizons = [1, 3, 5] as const;
const methods = ["reference", "challenger", "persistence", "normalized"] as const;
type Horizon = typeof horizons[number];
type Values = Record<typeof methods[number], number>;
type Formation = { formation: string; decisionAt: string; forecastSha256: string; scoreSha256: string;
  evidenceSha256: string; ledgerSha256: string };
type Spec = {
  schemaVersion: 1; trial: string;
  closestTrials: { earlierGrowthExtensionReportSha256: string; cashMarginFadeRegistrationSha256: string; cashMarginFadeScoreSha256: string };
  candidate: { referenceReachesMatureGrowthInYear: number; challengerReachesMatureGrowthInYear: number;
    primaryHorizon: Horizon; reportedHorizons: Horizon[] };
  gate: { minimumMatchedIssuersPerFormation: number; minimumChangedIssuersPerFormation: number;
    minimumBlockMaeImprovementPctPoints: number; maximumQuarterMaeRegressionPctPoints: number;
    maximumBlockP90RegressionPctPoints: number; maximumBlockAbsoluteMedianBiasRegressionPctPoints: number };
};
type Forecast = {
  securityId: string; issuerId: string | null; route: string | null; lens: string | null; stage: string | null;
  anchor: { revenue: number; shares: number | null; periodEnd: string } | null;
  paths: { horizon: Horizon; forecastRevenue: number | null; persistenceRevenue: number | null; normalizedRevenue: number | null }[];
};
type Decision = { securityId: string; issuerId: string | null; ticker: string; datedSic: number | null;
  decisionAt: string; decisionPrice: number | null; assumptions?: ScenarioAssumptions };
type Evidence = { securityId: string; annuals: AnnualFinancials[]; businessFacts: ValuationBusinessFacts;
  latest: { filed: string; periodEnd: string; cik: string; sic: number } };
type Candidate = { securityId: string; issuerId: string; revenue: number; fairValueMovePctOfQuote: number;
  predictions: { horizon: Horizon; values: Values }[] };
type CandidateCohort = { formation: string; originalRows: number; rows: Candidate[] };
type Outcome = Forecast & { actuals: { horizon: Horizon; target?: { acceptedAt: string }; revenue?: number | null;
  scopeChanged?: boolean }[] };
type Pair = { issuerId: string; acceptedAt: string; changed: boolean; errors: Values };

const parse = <T>(bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as T;
const jsonl = <T>(bytes: Buffer) => bytes.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as T);
function checked(path: string, digest: string) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), digest, path);
  return bytes;
}
function object(digest: string) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  return checked(join(objects, digest), digest);
}
function archive(value: unknown) {
  const bytes = gzipSync(JSON.stringify(value) + "\n");
  const digest = sha256(bytes);
  const path = join(objects, digest);
  if (existsSync(path)) object(digest);
  else writeFileSync(path, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}
const close = (left: number, right: number, security: string) =>
  assert.ok(Math.abs(left - right) <= 1e-10 * Math.max(1, Math.abs(left), Math.abs(right)), `Frozen path changed: ${security}`);

function predict(spec: Spec, formation: Formation, forecast: Forecast, decision: Decision, evidence: Evidence): Candidate {
  const { securityId, issuerId, ticker, datedSic, assumptions, decisionPrice: price } = decision;
  const anchor = forecast.anchor!;
  const latest = evidence.annuals.at(-1);
  assert.ok(issuerId && issuerId === forecast.issuerId && issuerId === evidence.latest.cik && ticker && datedSic === evidence.latest.sic &&
    latest?.periodEndDate === anchor.periodEnd && latest.revenue === anchor.revenue && anchor.shares &&
    assumptions?.lens === "fcf" && price && Date.parse(decision.decisionAt) === Date.parse(formation.decisionAt), securityId);
  const now = Date.parse(formation.decisionAt);
  const company = { ticker, cik: issuerId, sector: "", sic: datedSic, businessFacts: evidence.businessFacts,
    price, priceAsOf: formation.formation, annuals: evidence.annuals,
    cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0,
    lastFiling: { date: evidence.latest.filed, periodEnd: evidence.latest.periodEnd } };
  const route = { business: "operating", cyclical: false } as const;
  const reference = computeScenarioProjection(buildScenarioBasis(company, now, route), assumptions);
  const anonymous = computeScenarioProjection(buildScenarioBasis(
    { ...company, ticker: "ZZZZ", cik: "9999999999", price: 2 * price }, now, route,
  ), assumptions);
  assert.ok(reference && anonymous && reference.annualForecasts?.length === 5, securityId);
  assert.equal(anonymous.fairValueToday, reference.fairValueToday, securityId);
  assert.deepEqual(anonymous.annualForecasts, reference.annualForecasts, securityId);
  const openingGrowth = assumptions.revGrowth / 100;
  const matureGrowth = reference.terminalGrowthPct / 100;
  let candidateRevenue = anchor.revenue;
  let referenceRevenue = anchor.revenue;
  let equityPvDifference = 0;
  const path = reference.annualForecasts.map((step) => {
    const growth = (matureYear: number) => openingGrowth + (matureGrowth - openingGrowth) *
      Math.min(1, (step.year - 1) / (matureYear - 1));
    referenceRevenue *= 1 + growth(spec.candidate.referenceReachesMatureGrowthInYear);
    candidateRevenue *= 1 + growth(spec.candidate.challengerReachesMatureGrowthInYear);
    close(referenceRevenue, step.revenueBase, securityId);
    close(step.recurringCashFlow, step.lensMetric, securityId);
    close(step.dilutedShares, anchor.shares!, securityId);
    const cashDifference = step.recurringCashFlow * (candidateRevenue / step.revenueBase - 1);
    const exitFactor = step.year === 5 ? 1 + assumptions.exitMultiple : 1;
    equityPvDifference += cashDifference * exitFactor / (1 + reference.hurdleRatePct / 100) ** step.year;
    return { reference: step.revenueBase, challenger: candidateRevenue };
  });
  const fairValue = Math.max(0, reference.equityValueBeforeFloor + equityPvDifference) / anchor.shares;
  return { securityId, issuerId, revenue: anchor.revenue, fairValueMovePctOfQuote: 100 * (fairValue - reference.fairValueToday) / price,
    predictions: forecast.paths.map(({ horizon, forecastRevenue, persistenceRevenue, normalizedRevenue }) => {
      const values = path[horizon - 1];
      close(values.reference, forecastRevenue!, securityId);
      return { horizon, values: { ...values, persistence: persistenceRevenue!, normalized: normalizedRevenue! } };
    }) };
}

const codeSha256 = () => sha256(readFileSync(new URL(import.meta.url)));
const engine = () => captureEngine("src", ["lib/finance.ts"]);
function freeze(spec: Spec, specSha256: string, formations: Formation[]) {
  const data: CandidateCohort[] = formations.map((formation) => {
    const ledger = parse<{ decisionDate: string; decisionLedgerSha256: string; formationEvidenceSha256: string; rows: Forecast[] }>(
      object(formation.forecastSha256),
    );
    assert.equal(ledger.decisionDate, formation.formation);
    assert.equal(ledger.decisionLedgerSha256, formation.ledgerSha256);
    assert.equal(ledger.formationEvidenceSha256, formation.evidenceSha256);
    assert.ok(ledger.rows.every((row) => !("actuals" in row)), "Forecasts must be outcome blind.");
    const decisions = new Map(jsonl<Decision>(object(formation.ledgerSha256)).map((row) => [row.securityId, row]));
    const statements = new Map(jsonl<Evidence>(object(formation.evidenceSha256)).map((row) => [row.securityId, row]));
    const rows = ledger.rows.flatMap((row) => {
      if (row.route !== "operating" || row.lens !== "fcf" || row.stage !== "positive-cash-flow" || !row.anchor?.shares ||
          row.anchor.revenue <= 0 || row.paths.map(({ horizon }) => horizon).join() !== horizons.join() ||
          row.paths.some(({ forecastRevenue, persistenceRevenue, normalizedRevenue }) =>
            ![forecastRevenue, persistenceRevenue, normalizedRevenue].every(Number.isFinite))) return [];
      const decision = decisions.get(row.securityId);
      const evidence = statements.get(row.securityId);
      assert.ok(decision && evidence, row.securityId);
      return decision.datedSic === 3674 ? [] : [predict(spec, formation, row, decision, evidence)];
    });
    assert.equal(new Set(rows.map(({ issuerId }) => issuerId)).size, rows.length);
    return { formation: formation.formation, originalRows: ledger.rows.length, rows };
  });
  const source = engine();
  return { schemaVersion: 1, trial: spec.trial, registrationSha256: specSha256, runtime: process.version,
    codeSha256: codeSha256(), engineFiles: source.files, engineSha256: sha256(source.bytes), data: archive(data),
    formations: data.map(({ formation, originalRows, rows }) => ({ formation, originalRows, candidateRows: rows.length })) };
}

function summarize(pairs: Pair[]) {
  assert.ok(pairs.length, "No comparable revenue observations.");
  const statistics = (key: typeof methods[number]) => {
    const signed = pairs.map(({ errors }) => errors[key]).sort((a, b) => a - b);
    const absolute = signed.map(Math.abs).sort((a, b) => a - b);
    const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
    return { mae: average(absolute), meanSigned: average(signed),
      medianSigned: (signed[Math.floor((signed.length - 1) / 2)] + signed[Math.floor(signed.length / 2)]) / 2,
      p90: absolute[Math.ceil(absolute.length * 0.9) - 1] };
  };
  return { matched: pairs.length, issuers: new Set(pairs.map(({ issuerId }) => issuerId)).size,
    changed: pairs.filter(({ changed }) => changed).length, latestAcceptance: pairs.map(({ acceptedAt }) => acceptedAt).sort().at(-1)!,
    metrics: { reference: statistics("reference"), challenger: statistics("challenger"),
      persistence: statistics("persistence"), normalized: statistics("normalized") } };
}

function score(spec: Spec, specSha256: string, formations: Formation[], freezePath: string) {
  const frozenBytes = readFileSync(freezePath);
  const frozen = parse<ReturnType<typeof freeze>>(frozenBytes);
  assert.equal(frozen.registrationSha256, specSha256);
  assert.equal(frozen.codeSha256, codeSha256());
  assert.equal(frozen.engineSha256, sha256(engine().bytes));
  assert.equal(frozen.runtime, process.version);
  const data = parse<CandidateCohort[]>(gunzipSync(object(frozen.data.sha256)));
  const cohorts = formations.map((formation, index) => {
    const { rows, formation: date } = data[index];
    assert.equal(date, formation.formation);
    const scoreSource = parse<{ decisionDate: string; forecastSha256: string; rows: Outcome[] }>(object(formation.scoreSha256));
    assert.equal(scoreSource.forecastSha256, formation.forecastSha256);
    assert.equal(scoreSource.decisionDate, date);
    const observed = new Map(scoreSource.rows.map((row) => [row.securityId, row]));
    const horizons = spec.candidate.reportedHorizons.map((horizon) => {
      const pairs = rows.flatMap((row): Pair[] => {
        const outcome = observed.get(row.securityId);
        assert.ok(outcome?.issuerId === row.issuerId && outcome.anchor?.revenue === row.revenue, row.securityId);
        const actual = outcome.actuals.find((result) => result.horizon === horizon);
        if (!actual?.target || actual.scopeChanged || actual.revenue == null || !Number.isFinite(actual.revenue)) return [];
        const acceptedAt = new Date(actual.target.acceptedAt).toISOString();
        assert.ok(Date.parse(acceptedAt) > Date.parse(formation.decisionAt), row.securityId);
        const { values } = row.predictions.find((prediction) => prediction.horizon === horizon)!;
        const errors = Object.fromEntries(methods.map((name) => [name, 100 * (values[name] - actual.revenue!) / row.revenue])) as Values;
        return [{ issuerId: row.issuerId, acceptedAt, changed: Math.abs(errors.reference - errors.challenger) > 1e-9, errors }];
      });
      return { horizon, pairs, withheld: rows.length - pairs.length };
    });
    const moves = rows.map(({ fairValueMovePctOfQuote }) => Math.abs(fairValueMovePctOfQuote)).sort((a, b) => a - b);
    return { formation: date, horizons, fairValueGapMovePctPoints: { p90: moves[Math.ceil(0.9 * moves.length) - 1], max: moves.at(-1) } };
  });
  const primary = (cohort: typeof cohorts[number]) => cohort.horizons.find(({ horizon }) => horizon === spec.candidate.primaryHorizon)!.pairs;
  const limits = spec.gate;
  const blocks = [cohorts.slice(0, 4), cohorts.slice(4)].map((group) => {
    const pairs = group.flatMap(primary);
    const summary = summarize(pairs);
    const { reference, challenger, persistence, normalized } = summary.metrics;
    const [largest] = [...Map.groupBy(pairs, ({ issuerId }) => issuerId)].map(([issuerId, cases]) => ({
      issuerId, gain: cases.reduce((sum, { errors }) => sum + Math.abs(errors.reference) - Math.abs(errors.challenger), 0),
    })).sort((a, b) => b.gain - a.gain || a.issuerId.localeCompare(b.issuerId));
    const reduced = summarize(pairs.filter(({ issuerId }) => issuerId !== largest.issuerId));
    return { start: group[0].formation, end: group.at(-1)!.formation, ...summary, gates: {
      improvement: reference.mae - challenger.mae >= limits.minimumBlockMaeImprovementPctPoints,
      beatsControls: challenger.mae < Math.min(persistence.mae, normalized.mae),
      tail: challenger.p90 - reference.p90 <= limits.maximumBlockP90RegressionPctPoints,
      medianBias: Math.abs(challenger.medianSigned) - Math.abs(reference.medianSigned) <= limits.maximumBlockAbsoluteMedianBiasRegressionPctPoints,
      beatsAfterIssuerRemoval: methods.filter((name) => name !== "challenger").every((name) =>
        reduced.metrics.challenger.mae < reduced.metrics[name].mae),
    }, afterDroppingIssuer: { issuerId: largest.issuerId, ...reduced } };
  });
  const quarters = cohorts.map((cohort) => summarize(primary(cohort)));
  const gates = {
    chronologicalBlocks: Date.parse(blocks[0].latestAcceptance) < Date.parse(formations[4].decisionAt),
    matchedIssuers: quarters.every(({ issuers }) => issuers >= limits.minimumMatchedIssuersPerFormation),
    changedIssuers: quarters.every(({ changed }) => changed >= limits.minimumChangedIssuersPerFormation),
    quarterlyRegression: quarters.every(({ metrics }) => metrics.challenger.mae - metrics.reference.mae <= limits.maximumQuarterMaeRegressionPctPoints),
    blocks: blocks.every((block) => Object.values(block.gates).every(Boolean)),
  };
  return { schemaVersion: 1, trial: spec.trial, registrationSha256: specSha256, forecastFreezeSha256: sha256(frozenBytes),
    decision: Object.values(gates).every(Boolean) ? "development-pass" : "development-fail", gates, blocks,
    formations: cohorts.map(({ horizons, ...row }) => ({ ...row, horizons: horizons.map(({ pairs, ...comparison }) =>
      ({ ...comparison, ...summarize(pairs) })) })), detail: archive(cohorts) };
}

const [command, specPath, output, freezePath] = process.argv.slice(2);
assert.ok(specPath && output && (command === "freeze" ? !freezePath : command === "score" && freezePath),
  "Usage: valuation-research-revenue-fade.ts freeze REGISTRATION OUTPUT or score REGISTRATION OUTPUT FREEZE");
const specBytes = readFileSync(specPath);
const spec = parse<Spec>(specBytes);
assert.ok(spec.schemaVersion === 1 && spec.candidate.referenceReachesMatureGrowthInYear === 5 &&
  spec.candidate.challengerReachesMatureGrowthInYear === 3 && spec.candidate.primaryHorizon === 3 &&
  spec.candidate.reportedHorizons.join() === horizons.join());
const earlier = parse<{ formations: Formation[] }>(checked(join(root, "cash-margin-fade-registration.json"),
  spec.closestTrials.cashMarginFadeRegistrationSha256));
assert.equal(earlier.formations.length, 8);
const specSha256 = sha256(specBytes);
const result = command === "freeze" ? freeze(spec, specSha256, earlier.formations) :
  score(spec, specSha256, earlier.formations, freezePath);
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
