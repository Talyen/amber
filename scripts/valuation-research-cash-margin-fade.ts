import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  buildScenarioBasis, computeScenarioProjection, scenarioStartingMargin,
  type AnnualFinancials, type ScenarioAssumptions,
} from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { captureEngine, sha256 } from "./valuation-research-engine-archive.ts";

const objects = ".valuation-backtest/snapshots/objects";
const root = "research/valuation";
const horizons = [1, 3, 5] as const;
const methods = ["reference", "challenger", "persistence", "normalized"] as const;
type Year = typeof horizons[number];
type Values = Record<typeof methods[number], number>;
type Formation = { formation: string; decisionAt: string; forecastSha256: string; scoreSha256: string;
  evidenceSha256: string; ledgerSha256: string };
type Spec = { schemaVersion: number; trial: string; registeredAt: string; formations: Formation[];
  closestTrial: { registrationSha256: string; scoreSha256: string };
  candidate: { referenceYears: number; challengerYears: number; primaryHorizon: Year; reportedHorizons: Year[] };
  gate: { minimumMatchedIssuersPerFormation: number; minimumChangedIssuersPerFormation: number;
    minimumBlockMaeImprovementVsReferencePctOfFormationScale: number;
    maximumQuarterMaeRegressionVsReferencePctOfFormationScale: number;
    maximumBlockP90RegressionVsReferencePctOfFormationScale: number;
    maximumBlockAbsoluteMedianBiasRegressionVsReferencePctOfFormationScale: number } };
type Anchor = { shares: number | null; revenuePerShare: number | null; periodEnd: string };
type Forecast = { securityId: string; issuerId: string | null; route: string | null; lens: string | null;
  stage: string | null; anchor: Anchor | null; paths: { horizon: Year; forecastRevenue: number | null;
    forecastCash: number | null; persistenceCash: number | null; normalizedCash: number | null }[] };
type Evidence = { securityId: string; annuals: AnnualFinancials[]; businessFacts: ValuationBusinessFacts;
  latest: { filed: string; periodEnd: string; cik: string; sic: number } };
type Decision = { securityId: string; issuerId: string | null; ticker: string | null; datedSic: number | null;
  decisionAt: string; decisionPrice: number | null; assumptions?: ScenarioAssumptions };
type Candidate = { securityId: string; issuerId: string; scale: number; fairValueDelta: number;
  paths: { horizon: Year; cash: Values }[] };
type Actual = { horizon: Year; target?: { acceptedAt: string }; scopeChanged?: boolean;
  shareWithholding?: string | null; cashFlowPerFormationShare?: number | null };
type Outcome = Forecast & { actuals: Actual[] };
type Pair = { issuerId: string; acceptedAt: string; changed: boolean; errors: Values };

const parse = <T>(bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as T;
const jsonl = <T>(bytes: Buffer) => bytes.toString("utf8").trimEnd().split("\n").map((value) => JSON.parse(value) as T);
function checked(file: string, digest: string) {
  const bytes = readFileSync(file);
  assert.equal(sha256(bytes), digest, `Changed trial input: ${file}`);
  return bytes;
}
function object(digest: string) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  return checked(join(objects, digest), digest);
}
function archive(value: unknown) {
  const bytes = gzipSync(JSON.stringify(value) + "\n");
  const digest = sha256(bytes);
  const target = join(objects, digest);
  if (existsSync(target)) object(digest);
  else writeFileSync(target, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}
function near(a: number, b: number, id: string) {
  assert.ok(Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(a), Math.abs(b)), `Changed baseline: ${id}`);
}

function predict(spec: Spec, formation: Formation, row: Forecast, decision: Decision, evidence: Evidence): Candidate {
  const latest = evidence.annuals.at(-1);
  const { assumptions, decisionPrice: price, ticker, issuerId, datedSic } = decision;
  const { shares, revenuePerShare: scale, periodEnd } = row.anchor!;
  assert.ok(latest && assumptions?.lens === "fcf" && price && ticker && datedSic !== null &&
    issuerId && issuerId === row.issuerId && issuerId === evidence.latest.cik &&
    latest.periodEndDate === periodEnd && shares && scale &&
    Date.parse(decision.decisionAt) === Date.parse(formation.decisionAt), row.securityId);
  const company = { ticker, cik: issuerId, sector: "", price, priceAsOf: formation.formation, sic: datedSic,
    businessFacts: evidence.businessFacts, annuals: evidence.annuals, cashAndEquiv: latest.cashAndEquiv ?? 0,
    totalDebt: latest.totalDebt ?? 0, lastFiling: { date: evidence.latest.filed, periodEnd: evidence.latest.periodEnd } };
  const route = { business: "operating", cyclical: datedSic === 3674 } as const;
  const now = Date.parse(formation.decisionAt);
  const basis = buildScenarioBasis(company, now, route);
  const reference = computeScenarioProjection(basis, assumptions);
  const anonymous = computeScenarioProjection(buildScenarioBasis(
    { ...company, ticker: "ZZZZ", cik: "9999999999", price: 2 * price }, now, route,
  ), assumptions);
  assert.ok(reference?.annualForecasts && anonymous && reference.annualForecasts.length === 5);
  assert.equal(anonymous.fairValueToday, reference.fairValueToday);
  assert.deepEqual(anonymous.annualForecasts, reference.annualForecasts);
  near(latest.revenue / shares, scale, row.securityId);
  const start = scenarioStartingMargin(basis, "fcf");
  assert.ok(start !== null && Number.isFinite(start));
  const opening = Math.max(-0.15, Math.min(0.6, start / 100));
  const target = Math.max(0.01, Math.min(0.65, assumptions.targetMargin / 100));
  const { referenceYears, challengerYears } = spec.candidate;
  const delta = reference.annualForecasts.map(({ year, revenueBase, lensMetric, recurringCashFlow }) => {
    near(revenueBase * (opening + (target - opening) * year / referenceYears), lensMetric, row.securityId);
    near(lensMetric, recurringCashFlow, row.securityId);
    return revenueBase * (target - opening) * (Math.min(1, year / challengerYears) - year / referenceYears);
  });
  assert.ok(delta.at(-1) === 0);
  // A fixed year-five operating cash flow leaves the incumbent terminal value unchanged.
  const cashPvChange = delta.reduce((sum, difference, index) =>
    sum + difference / (1 + reference.hurdleRatePct / 100) ** (index + 1), 0);
  const fairValueDelta = Math.max(0, reference.equityValueBeforeFloor + cashPvChange) / shares - reference.fairValueToday;
  const paths = row.paths.map((path) => {
    const step = reference.annualForecasts![path.horizon - 1];
    assert.ok(step.afterTaxInterest !== null);
    near(step.dilutedShares, shares, row.securityId);
    near(step.revenueBase, path.forecastRevenue!, row.securityId);
    near((step.recurringCashFlow - step.afterTaxInterest) / shares, path.forecastCash!, row.securityId);
    return { horizon: path.horizon, cash: { reference: path.forecastCash!, persistence: path.persistenceCash!,
      normalized: path.normalizedCash!, challenger: path.forecastCash! + delta[path.horizon - 1] / shares } };
  });
  return { securityId: row.securityId, issuerId, scale, fairValueDelta, paths };
}

function freeze(spec: Spec, registrationSha256: string) {
  const engine = captureEngine("src", ["lib/finance.ts"]);
  const data = spec.formations.map((formation) => {
    const forecast = parse<{ decisionDate: string; decisionLedgerSha256: string; formationEvidenceSha256: string; rows: Forecast[] }>(
      object(formation.forecastSha256),
    );
    assert.equal(forecast.decisionDate, formation.formation);
    assert.equal(forecast.decisionLedgerSha256, formation.ledgerSha256);
    assert.equal(forecast.formationEvidenceSha256, formation.evidenceSha256);
    assert.ok(forecast.rows.every((row) => !("actuals" in row)));
    const decisions = new Map(jsonl<Decision>(object(formation.ledgerSha256)).map((row) => [row.securityId, row]));
    const evidence = new Map(jsonl<Evidence>(object(formation.evidenceSha256)).map((row) => [row.securityId, row]));
    const rows = forecast.rows.flatMap((row) => {
      if (row.route !== "operating" || row.lens !== "fcf" || row.stage !== "positive-cash-flow" ||
          !row.issuerId || !row.anchor?.shares || !row.anchor.revenuePerShare ||
          row.paths.map(({ horizon }) => horizon).join() !== horizons.join() ||
          row.paths.some((path) => [path.forecastCash, path.forecastRevenue, path.persistenceCash, path.normalizedCash]
            .some((value) => value === null || !Number.isFinite(value)))) return [];
      const decision = decisions.get(row.securityId);
      const source = evidence.get(row.securityId);
      assert.ok(decision && source, row.securityId);
      return [predict(spec, formation, row, decision, source)];
    });
    assert.equal(new Set(rows.map(({ issuerId }) => issuerId)).size, rows.length);
    return { formation: formation.formation, originalRows: forecast.rows.length, rows };
  });
  return { schemaVersion: 1, trial: spec.trial, registrationSha256, runtime: process.version,
    codeSha256: sha256(readFileSync(new URL(import.meta.url))), engineFiles: engine.files,
    engineSha256: sha256(engine.bytes), data: archive(data),
    formations: data.map(({ formation, originalRows, rows }) => ({ formation, originalRows, candidateRows: rows.length })) };
}

function describe(pairs: Pair[]) {
  const metrics = (key: typeof methods[number]) => {
    assert.ok(pairs.length > 0, "No matched observations");
    const errors = pairs.map(({ errors }) => errors[key]).sort((a, b) => a - b);
    const abs = errors.map(Math.abs).sort((a, b) => a - b);
    const half = Math.floor(errors.length / 2);
    return { mae: abs.reduce((sum, value) => sum + value, 0) / abs.length, meanSigned:
      errors.reduce((sum, value) => sum + value, 0) / errors.length,
      medianSigned: errors.length % 2 ? errors[half] : (errors[half - 1] + errors[half]) / 2,
      p90: abs[Math.ceil(abs.length * 0.9) - 1] };
  };
  return { paired: pairs.length, issuers: new Set(pairs.map(({ issuerId }) => issuerId)).size,
    changed: pairs.filter(({ changed }) => changed).length,
    latestAcceptance: pairs.map(({ acceptedAt }) => new Date(acceptedAt).toISOString()).sort().at(-1)!,
    metrics: { reference: metrics("reference"), challenger: metrics("challenger"),
      persistence: metrics("persistence"), normalized: metrics("normalized") } };
}

function score(spec: Spec, registrationSha256: string, freezePath: string) {
  const frozenInput = readFileSync(freezePath);
  const frozen = parse<ReturnType<typeof freeze>>(frozenInput);
  assert.equal(frozen.registrationSha256, registrationSha256);
  assert.equal(frozen.codeSha256, sha256(readFileSync(new URL(import.meta.url))));
  assert.equal(frozen.engineSha256, sha256(captureEngine("src", ["lib/finance.ts"]).bytes));
  assert.equal(frozen.runtime, process.version);
  const data = parse<{ formation: string; rows: Candidate[] }[]>(gunzipSync(object(frozen.data.sha256)));
  const previous = parse<{ formations: Formation[] }>(
    checked(join(root, "capex-trial-registration.json"), spec.closestTrial.registrationSha256),
  );
  assert.deepEqual(spec.formations, previous.formations, "Only the registered development evidence may be scored");
  checked(join(root, "capex-trial-score.json"), spec.closestTrial.scoreSha256);
  const cohorts = spec.formations.map((entry, index) => {
    const cohort = data[index];
    assert.equal(cohort.formation, entry.formation);
    const outcome = parse<{ forecastSha256: string; decisionDate: string; rows: Outcome[] }>(object(entry.scoreSha256));
    assert.equal(outcome.forecastSha256, entry.forecastSha256);
    assert.equal(outcome.decisionDate, entry.formation);
    const actuals = new Map(outcome.rows.map((row) => [row.securityId, row]));
    const comparisons = horizons.map((horizon) => {
      const pairs = cohort.rows.flatMap((row): Pair[] => {
        const observation = actuals.get(row.securityId);
        assert.ok(observation && observation.issuerId === row.issuerId && observation.anchor?.revenuePerShare === row.scale);
        const actual = observation.actuals.find((target) => target.horizon === horizon);
        const cash = actual?.cashFlowPerFormationShare;
        if (!actual?.target || actual.scopeChanged || actual.shareWithholding || cash == null || !Number.isFinite(cash)) return [];
        assert.ok(Date.parse(actual.target.acceptedAt) > Date.parse(entry.decisionAt));
        const prediction = row.paths.find((path) => path.horizon === horizon)!.cash;
        const errors = Object.fromEntries(methods.map((name) => [name, (prediction[name] - cash) / row.scale * 100])) as Values;
        return [{ issuerId: row.issuerId, acceptedAt: actual.target.acceptedAt,
          changed: Math.abs(prediction.reference - prediction.challenger) > 1e-12, errors }];
      });
      return { horizon, withheld: cohort.rows.length - pairs.length, pairs };
    });
    const moves = cohort.rows.map(({ fairValueDelta }) => Math.abs(fairValueDelta)).sort((a, b) => a - b);
    return { formation: entry.formation, comparisons, fairValueMoves: { p90AbsUsd: moves[Math.ceil(moves.length * .9) - 1],
      maxAbsUsd: moves.at(-1) } };
  });
  const primary = spec.candidate.primaryHorizon;
  const results = cohorts.map(({ comparisons, ...cohort }) => ({
    ...cohort, horizons: comparisons.map(({ horizon, withheld, pairs }) => ({ horizon, withheld, ...describe(pairs) })),
  }));
  const aligned = ({ comparisons }: typeof cohorts[number]) => comparisons.find(({ horizon }) => horizon === primary)!.pairs;
  const gate = spec.gate;
  const blocks = [cohorts.slice(0, 4), cohorts.slice(4)].map((group) => {
    const pairs = group.flatMap(aligned);
    const summary = describe(pairs);
    const { reference, challenger, persistence, normalized } = summary.metrics;
    const [largest] = [...Map.groupBy(pairs, ({ issuerId }) => issuerId)].map(([issuerId, cases]) => ({
      issuerId, gain: cases.reduce((total, { errors }) => total + Math.abs(errors.reference) - Math.abs(errors.challenger), 0),
    })).sort((a, b) => b.gain - a.gain || a.issuerId.localeCompare(b.issuerId));
    const sensitivity = describe(pairs.filter(({ issuerId }) => issuerId !== largest.issuerId));
    return { start: group[0].formation, end: group.at(-1)!.formation, ...summary, gates: {
      improvement: reference.mae - challenger.mae >= gate.minimumBlockMaeImprovementVsReferencePctOfFormationScale,
      beatsBothControls: challenger.mae < Math.min(persistence.mae, normalized.mae),
      tail: challenger.p90 - reference.p90 <= gate.maximumBlockP90RegressionVsReferencePctOfFormationScale,
      bias: Math.abs(challenger.medianSigned) - Math.abs(reference.medianSigned) <=
        gate.maximumBlockAbsoluteMedianBiasRegressionVsReferencePctOfFormationScale,
      beatsAfterIssuerRemoval: methods.filter((key) => key !== "challenger").every((key) =>
        sensitivity.metrics.challenger.mae < sensitivity.metrics[key].mae),
    }, afterDroppingIssuer: { issuerId: largest.issuerId, ...sensitivity } };
  });
  const summary = results.flatMap(({ horizons }) => horizons.filter(({ horizon }) => horizon === primary));
  const gates = {
    chronologicalBlocks: Date.parse(blocks[0].latestAcceptance) < Date.parse(spec.formations[4].decisionAt),
    matchedIssuers: summary.every(({ issuers }) => issuers >= gate.minimumMatchedIssuersPerFormation),
    changedIssuers: summary.every(({ changed }) => changed >= gate.minimumChangedIssuersPerFormation),
    quarterlyRegression: summary.every(({ metrics }) => metrics.challenger.mae - metrics.reference.mae <=
      gate.maximumQuarterMaeRegressionVsReferencePctOfFormationScale),
    blocks: blocks.every(({ gates }) => Object.values(gates).every(Boolean)),
  };
  return { schemaVersion: 1, trial: spec.trial, registrationSha256, forecastFreezeSha256: sha256(frozenInput),
    decision: Object.values(gates).every(Boolean) ? "development-pass" : "development-fail",
    gates, formations: results, blocks, detail: archive(cohorts) };
}

const [command, specPath, output, frozenPath] = process.argv.slice(2);
assert.ok(specPath && output && (command === "freeze" ? !frozenPath : command === "score" && frozenPath),
  "Usage: valuation-research-cash-margin-fade.ts freeze REGISTRATION OUTPUT or score REGISTRATION OUTPUT FREEZE");
const input = readFileSync(specPath);
const spec = parse<Spec>(input);
assert.ok(spec.schemaVersion === 1 && spec.formations.length === 8 &&
  spec.candidate.referenceYears === 5 && spec.candidate.challengerYears === 3 && spec.candidate.primaryHorizon === 3 &&
  spec.candidate.reportedHorizons.join() === horizons.join());
const result = command === "freeze" ? freeze(spec, sha256(input)) : score(spec, sha256(input), frozenPath);
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
