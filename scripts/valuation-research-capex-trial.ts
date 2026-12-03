import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { buildScenarioBasis, computeScenarioProjection, type AnnualFinancials, type ScenarioAssumptions } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import type { Horizon, OriginalFiling } from "./valuation-research-actuals.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import type { SecFact } from "./valuation-research-sec.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";

type Period = AnnualFinancials & { periodEndDate: string; evidence: Record<string, SecFact[]> };
type Evidence = { securityId: string; annuals: Period[]; businessFacts: ValuationBusinessFacts;
  latest: { filed: string; periodEnd: string } };
type Decision = { securityId: string; issuerId: string | null; ticker: string | null; datedSic: number | null;
  decisionPrice: number | null; assumptions?: ScenarioAssumptions };
type ArchivedForecast = { securityId: string; issuerId: string | null; route: string | null; lens: string | null; stage: string | null;
  anchor: { periodEnd: string; revenue: number; revenuePerShare: number | null; shares: number | null } | null;
  paths: { horizon: Horizon; forecastRevenue: number | null; forecastCash: number | null;
    normalizedCash: number | null; persistenceCash: number | null }[] };
type Actual = { horizon: Horizon; target?: OriginalFiling; mode?: "fiscal" | "TTM"; shareWithholding?: string | null;
  scopeChanged?: boolean; actualSharesInFormationUnits?: number | null; cashFlowPerFormationShare?: number | null;
  facts?: { capex?: { tag: string; val: number; unit: string; accn: string; start?: string; end: string }[] } };
type StatementCoverage = { formation: string; histories: { issuerId: string; capexCovered: boolean; materialAcquisition: boolean;
  periods: { reportedCapex: number; totalLine: number; periodEnd: string;
    values: { tag: string; taxonomy: string; amount: number; line: number }[] }[] }[] };
type Formation = { formation: string; decisionAt: string; forecastSha256: string; scoreSha256: string;
  ledgerSha256: string; evidenceSha256: string };
type Spec = { schemaVersion: number; trial: string; registeredAt: string; closestTrial: { sha256: string };
  target: { tag: string; currency: string; primaryHorizon: Horizon; reportedHorizons: Horizon[] };
  comparison: { referenceCurrentWeight: number; challengerCurrentWeight: number; normalizedRevenueGrowth: number };
  gate: { minimumMatchedIssuersPerFormation: number; minimumChangedIssuersPerFormation: number;
    minimumBlockMaeImprovementVsReferencePctOfFormationScale: number;
    maximumQuarterMaeRegressionVsReferencePctOfFormationScale: number;
    maximumBlockP90RegressionVsReferencePctOfFormationScale: number;
    maximumBlockAbsoluteMedianBiasRegressionVsReferencePctOfFormationScale: number };
  receipts: { formationInputsSha256: string; statementInputsSha256: string; coverageSha256: string }; formations: Formation[] };
const methods = ["reference", "challenger", "persistence", "normalized"] as const;
type Values = Record<typeof methods[number], number>;
type Step = { year: number; revenuePerShare: number; capex: Values; referenceCash: number; challengerCash: number };
type TrialRow = { securityId: string; issuerId: string; ticker: string | null; scale: number; openingCapexMargin: number;
  historicalCapexMargin: number; materialAcquisition: boolean; steps: Step[];
  terminal: { r: number; g: number; fcfMultiple: number; interimDeltaPerShare: number;
    continuingDeltaPerShare: number; intrinsicDeltaPerShare: number; referencePerShare: number; challengerPerShare: number } | null };
type Pair = { securityId: string; issuerId: string; actualCapex: number; availableAt: string; capexErrors: Values;
  cashErrors: { reference: number; challenger: number } | null; changed: boolean; materialAcquisition: boolean };

const store = ".valuation-backtest/snapshots/objects";
const research = "research/valuation";
const million = 1e6;
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const records = <T>(bytes: Buffer): T[] => bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as T);
function checked(path: string, digest: string) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), digest, `Archive digest changed for ${path}.`);
  return bytes;
}
const object = (digest: string) => checked(join(store, digest), digest);
const receipt = (name: string, digest: string) => checked(join(research, name), digest);

function archive(value: unknown) {
  const bytes = gzipSync(JSON.stringify(value) + "\n");
  const digest = sha256(bytes);
  const path = join(store, digest);
  if (existsSync(path)) object(digest);
  else writeFileSync(path, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}

function equalNumber(lhs: number, rhs: number, label: string) {
  assert.ok(Math.abs(lhs - rhs) <= 1e-11 * Math.max(1, Math.abs(lhs), Math.abs(rhs)), label);
}

function trialRow(row: Decision, source: Evidence, previous: ArchivedForecast, spec: Spec, formation: Formation,
  history: StatementCoverage["histories"][number]): TrialRow {
  const latest = source.annuals.at(-1)!;
  const annuals = source.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").slice(-3);
  const shares = previous.anchor?.shares;
  assert.ok(row.assumptions?.lens === "fcf" && row.ticker && row.decisionPrice && shares && shares > 0 &&
    row.datedSic != null && row.datedSic !== 3674 && latest.revenue > 0 && latest.capex > 0, row.securityId);
  assert.equal(latest.periodEndDate, previous.anchor?.periodEnd);
  assert.equal(latest.dilutedShares, shares);
  assert.ok(annuals.length === 3 && annuals.every(({ capex, revenue, periodEndDate }, index) =>
    revenue > 0 && capex > 0 && periodEndDate === history.periods[index].periodEnd && capex === history.periods[index].reportedCapex));
  const company = { ticker: row.ticker, cik: row.issuerId ?? undefined, sector: "", sic: row.datedSic,
    businessFacts: source.businessFacts, price: row.decisionPrice, priceAsOf: formation.formation,
    cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals: source.annuals,
    lastFiling: { date: source.latest.filed, periodEnd: source.latest.periodEnd } };
  const route = { business: "operating", cyclical: false } as const;
  const basis = buildScenarioBasis(company, Date.parse(formation.decisionAt), route);
  const projection = computeScenarioProjection(basis, row.assumptions);
  const anonymousBasis = buildScenarioBasis({ ...company, ticker: "ZZZZ", cik: "9999999999", price: 2 * company.price },
    Date.parse(formation.decisionAt), route);
  const anonymousProjection = computeScenarioProjection(anonymousBasis, row.assumptions);
  assert.ok(projection?.annualForecasts && projection.annualForecasts.length === 5 && basis.model && anonymousProjection);
  assert.deepEqual(anonymousProjection.annualForecasts, projection.annualForecasts);
  assert.equal(anonymousProjection.fairValueToday, projection.fairValueToday);
  const rowMargins = annuals.map((annual) => {
    const interest = Math.max(0, annual.totalDebt ?? company.totalDebt) * 0.05 * (1 - 0.25);
    return { net: (annual.operatingCashFlow - annual.capex - annual.sbc + interest) / annual.revenue * 100,
      grossCapex: annual.capex / annual.revenue };
  }).sort((a, b) => a.net - b.net);
  const historicalNet = rowMargins[1].net;
  const tied = rowMargins.filter(({ net }) => net === historicalNet);
  const historyMargin = tied.reduce((sum, { grossCapex }) => sum + grossCapex, 0) / tied.length;
  const medianCapex = rowMargins.map(({ grossCapex }) => grossCapex).sort((a, b) => a - b)[1];
  const openingMargin = latest.capex / latest.revenue;
  const { referenceCurrentWeight, challengerCurrentWeight, normalizedRevenueGrowth } = spec.comparison;
  equalNumber(basis.model.sustainableFcfMargin, historicalNet * (1 - referenceCurrentWeight) +
    (basis.trueFcfMargin + basis.model.interestMargin) * referenceCurrentWeight, `Incumbent margin mix ${row.securityId}`);
  const grossMargin = (weight: number, year: number) => openingMargin +
    (historyMargin - openingMargin) * (1 - weight) * year / 5;
  const steps = projection.annualForecasts.map(({ year, revenueBase, recurringCashFlow, afterTaxInterest, dilutedShares }) => {
    assert.equal(dilutedShares, shares);
    assert.notEqual(afterTaxInterest, null);
    const old = previous.paths.find(({ horizon }) => horizon === year);
    const revenuePerShare = revenueBase / shares;
    const referenceCash = (recurringCashFlow - afterTaxInterest!) / shares;
    if (old) {
      assert.ok(old.forecastCash != null && old.forecastRevenue != null);
      equalNumber(referenceCash, old.forecastCash, `Frozen cash-flow projection ${row.securityId}/${year}`);
      equalNumber(revenueBase, old.forecastRevenue, `Frozen revenue projection ${row.securityId}/${year}`);
    }
    const capex = {
      reference: revenuePerShare * grossMargin(referenceCurrentWeight, year),
      challenger: revenuePerShare * grossMargin(challengerCurrentWeight, year),
      persistence: latest.capex / shares,
      normalized: medianCapex * latest.revenue / shares * (1 + normalizedRevenueGrowth) ** year,
    };
    return { year, revenuePerShare, capex, referenceCash, challengerCash: referenceCash + capex.reference - capex.challenger };
  });
  const g = projection.terminalGrowthPct / 100;
  const r = projection.hurdleRatePct / 100;
  equalNumber(steps[4].revenuePerShare / steps[3].revenuePerShare - 1, g, "Stable growth reconciles to the annual path");
  const year5EnterpriseCash = projection.annualForecasts[4].recurringCashFlow / shares;
  const terminalCashChange = steps[4].capex.reference - steps[4].capex.challenger;
  let terminal: TrialRow["terminal"] = null;
  if (r > g && g > -1 && year5EnterpriseCash > 0 && year5EnterpriseCash + terminalCashChange > 0) {
    const fcfMultiple = (1 + g) / (r - g);
    const interimDeltaPerShare = steps.reduce((sum, { year, capex }) =>
      sum + (capex.reference - capex.challenger) / (1 + r) ** year, 0);
    const continuingDeltaPerShare = fcfMultiple * terminalCashChange / (1 + r) ** 5;
    const intrinsicDeltaPerShare = interimDeltaPerShare + continuingDeltaPerShare;
    const referencePerShare = basis.netCash / shares + year5EnterpriseCash * fcfMultiple / (1 + r) ** 5 +
      projection.annualForecasts.reduce((sum, { year, recurringCashFlow }) => sum + recurringCashFlow / shares / (1 + r) ** year, 0);
    terminal = { r, g, fcfMultiple, interimDeltaPerShare, continuingDeltaPerShare, intrinsicDeltaPerShare,
      referencePerShare, challengerPerShare: referencePerShare + intrinsicDeltaPerShare };
  }
  const scale = latest.revenue / shares;
  assert.equal(scale, previous.anchor?.revenuePerShare);
  return { securityId: row.securityId, issuerId: previous.issuerId!, ticker: row.ticker, scale, openingCapexMargin: openingMargin,
    historicalCapexMargin: historyMargin, materialAcquisition: history.materialAcquisition, steps, terminal };
}

function freeze(spec: Spec, registrationSha256: string) {
  object(spec.closestTrial.sha256);
  const formInput = parse<{ formations: { decisionAt: string; evidenceSha256: string; ledgerSha256: string }[] }>(
    receipt("reinvestment-input-receipt.json", spec.receipts.formationInputsSha256));
  const audited = parse<{ inputReceiptSha256: string; detail: { sha256: string } }>(
    receipt("cash-statement-input-receipt.json", spec.receipts.statementInputsSha256));
  assert.equal(audited.inputReceiptSha256, spec.receipts.formationInputsSha256);
  const sources = parse<StatementCoverage[]>(gunzipSync(object(audited.detail.sha256)));
  const cohorts = spec.formations.map((formation, index) => {
    const { decisionAt, evidenceSha256, ledgerSha256 } = formInput.formations[index];
    assert.deepEqual({ decisionAt, evidenceSha256, ledgerSha256 },
      { decisionAt: formation.decisionAt, evidenceSha256: formation.evidenceSha256, ledgerSha256: formation.ledgerSha256 });
    const source = sources[index];
    assert.equal(source.formation, formation.formation);
    const histories = new Map(source.histories.filter(({ capexCovered, periods }) => capexCovered && periods.every((period) =>
      period.values.filter(({ tag, taxonomy, amount, line }) => tag === spec.target.tag && taxonomy.startsWith("us-gaap/") &&
        line > period.totalLine && amount === -period.reportedCapex * million).length === 1)).map((row) => [row.issuerId, row]));
    const evidence = new Map(records<Evidence>(object(evidenceSha256)).map((row) => [row.securityId, row]));
    const ledger = new Map(records<Decision>(object(ledgerSha256)).map((row) => [row.securityId, row]));
    const forecast = parse<{ decisionDate: string; rows: ArchivedForecast[] }>(object(formation.forecastSha256));
    assert.equal(forecast.decisionDate, formation.formation);
    assert.ok(forecast.rows.every((row) => !("actuals" in row)));
    const rows: TrialRow[] = [];
    const omitted: Record<string, string> = {};
    for (const row of forecast.rows) {
      const history = row.issuerId ? histories.get(row.issuerId) : undefined;
      if (!history || row.route !== "operating" || row.lens !== "fcf" || row.stage !== "positive-cash-flow" || !row.anchor?.revenuePerShare) continue;
      const issuer = ledger.get(row.securityId);
      const snapshot = evidence.get(row.securityId);
      const latest = snapshot?.annuals.at(-1);
      if (!latest || !issuer || issuer.issuerId !== row.issuerId || !snapshot) throw new Error(`Missing decision evidence ${row.securityId}`);
      const facts = latest.evidence.capex;
      if (facts?.length !== (latest.fiscalYear === "TTM" ? 3 : 1) || facts.some((fact) => fact.tag !== spec.target.tag ||
        fact.taxonomy !== "us-gaap" || fact.unit !== spec.target.currency || !filingAvailableAt({ accession: fact.accession,
          acceptedAt: fact.acceptedAt, publishedAt: fact.filedAt }, { date: formation.formation, closeAt: decisionAt }))) {
        omitted[row.securityId] = "current-capex-tag-or-filing-context";
        continue;
      }
      if (row.paths.some((path) => path.forecastCash === null || path.normalizedCash === null || path.persistenceCash === null)) {
        omitted[row.securityId] = "missing-existing-comparable-control";
        continue;
      }
      rows.push(trialRow(issuer, snapshot, row, spec, formation, history));
    }
    assert.equal(new Set(rows.map(({ issuerId }) => issuerId)).size, rows.length, "Duplicate formation issuer");
    assert.ok(rows.length >= spec.gate.minimumMatchedIssuersPerFormation);
    return { formation: formation.formation, forecastSha256: formation.forecastSha256, studiedHistories: histories.size, rows, omitted };
  });
  const pinnedCode = ["scripts/valuation-research-capex-trial.ts", "scripts/valuation-research-engine-archive.ts",
    "scripts/valuation-research-time.ts", "src/lib/finance.ts", "src/lib/market-price.ts", "src/lib/valuation-business.ts"];
  return { schemaVersion: 1, trial: spec.trial, frozenAt: new Date().toISOString(), registrationSha256, runtime: process.version,
    code: Object.fromEntries(pinnedCode.map((file) => [file, sha256(readFileSync(file))])), data: archive(cohorts),
    formations: cohorts.map(({ formation, studiedHistories, rows, omitted }) =>
      ({ formation, studiedHistories, forecastRows: rows.length, omitted: Object.keys(omitted).length })) };
}

function metrics(errors: number[]) {
  if (!errors.length) return null;
  const abs = errors.map(Math.abs).sort((a, b) => a - b);
  const signed = errors.toSorted((a, b) => a - b);
  const middle = Math.floor(signed.length / 2);
  return { mae: abs.reduce((sum, value) => sum + value, 0) / abs.length,
    medianSigned: signed.length % 2 ? signed[middle] : (signed[middle - 1] + signed[middle]) / 2,
    meanSigned: signed.reduce((sum, value) => sum + value, 0) / signed.length,
    p90: abs[Math.ceil(abs.length * 0.9) - 1] };
}

function describe(pairs: Pair[]) {
  return { paired: pairs.length, changed: pairs.filter((pair) => pair.changed).length,
    issuers: new Set(pairs.map(({ issuerId }) => issuerId)).size,
    latestAcceptance: pairs.map(({ availableAt }) => availableAt).sort().at(-1) ?? null,
    capex: Object.fromEntries(methods.map((method) => [method, metrics(pairs.map(({ capexErrors }) => capexErrors[method]))])) as
      Record<typeof methods[number], ReturnType<typeof metrics>>,
    cash: { reference: metrics(pairs.flatMap(({ cashErrors }) => cashErrors ? [cashErrors.reference] : [])),
      challenger: metrics(pairs.flatMap(({ cashErrors }) => cashErrors ? [cashErrors.challenger] : [])) } };
}

function pair(row: TrialRow, actual: Actual | undefined, year: Horizon, formation: string, spec: Spec): Pair | string {
  if (!actual?.target) return "missing-original-target";
  if (actual.scopeChanged || actual.shareWithholding) return actual.shareWithholding ?? "documented-scope-change";
  const charges = actual.facts?.capex;
  const shares = actual.actualSharesInFormationUnits;
  if (!shares || shares <= 0 || charges?.length !== (actual.mode === "TTM" ? 3 : 1) ||
    charges.some(({ tag, unit, val }) => tag !== spec.target.tag || unit !== spec.target.currency || !Number.isFinite(val))) return "missing-aligned-capex";
  assert.ok(Date.parse(actual.target.acceptedAt) > Date.parse(formation));
  const usd = actual.mode === "TTM" ? Math.abs(charges[0].val) + Math.abs(charges[1].val) - Math.abs(charges[2].val) :
    Math.abs(charges[0].val);
  if (usd < 0) return "negative-gross-capex";
  const actualCapex = usd / million / shares;
  const step = row.steps[year - 1];
  const error = (prediction: number, outcome: number) => (prediction - outcome) / row.scale * 100;
  const capexErrors = Object.fromEntries(methods.map((name) => [name, error(step.capex[name], actualCapex)])) as Values;
  const actualCash = actual.cashFlowPerFormationShare;
  return { securityId: row.securityId, issuerId: row.issuerId, actualCapex, availableAt: actual.target.acceptedAt, capexErrors,
    cashErrors: actualCash == null ? null : { reference: error(step.referenceCash, actualCash), challenger: error(step.challengerCash, actualCash) },
    changed: Math.abs(step.capex.reference - step.capex.challenger) > 1e-12, materialAcquisition: row.materialAcquisition };
}

function score(spec: Spec, registrationSha256: string, freezePath: string) {
  const frozenBytes = readFileSync(freezePath);
  const frozen = parse<ReturnType<typeof freeze>>(frozenBytes);
  assert.equal(frozen.registrationSha256, registrationSha256);
  assert.ok(Date.parse(frozen.frozenAt) >= Date.parse(spec.registeredAt));
  for (const [file, digest] of Object.entries(frozen.code)) checked(file, digest);
  const cohorts = parse<{ formation: string; forecastSha256: string; rows: TrialRow[] }[]>(gunzipSync(object(frozen.data.sha256)));
  const available = parse<{ formations: { formation: string; scoreSha256: string; horizons: { horizon: Horizon; pairedIssuers: number }[] }[] }>(
    receipt("capex-coverage-receipt.json", spec.receipts.coverageSha256));
  const details = spec.formations.map((formation, index) => {
    const cohort = cohorts[index];
    assert.equal(cohort.formation, formation.formation);
    assert.equal(cohort.forecastSha256, formation.forecastSha256);
    assert.equal(available.formations[index].scoreSha256, formation.scoreSha256);
    const observed = parse<{ decisionDate: string; forecastSha256: string; rows: { securityId: string; issuerId: string; actuals: Actual[] }[] }>(
      object(formation.scoreSha256));
    assert.equal(observed.decisionDate, cohort.formation);
    assert.equal(observed.forecastSha256, cohort.forecastSha256);
    const actuals = new Map(observed.rows.map((row) => [row.securityId, row]));
    const horizons = spec.target.reportedHorizons.map((year) => {
      const pairs: Pair[] = [];
      const omitted: Record<string, string> = {};
      for (const row of cohort.rows) {
        const observedRow = actuals.get(row.securityId);
        assert.equal(observedRow?.issuerId, row.issuerId);
        const item = pair(row, observedRow?.actuals.find(({ horizon }) => horizon === year), year, formation.formation, spec);
        if (typeof item === "string") omitted[row.securityId] = item;
        else pairs.push(item);
      }
      const upperBound = available.formations[index].horizons.find(({ horizon }) => horizon === year)?.pairedIssuers;
      assert.equal(pairs.length + Object.values(omitted).filter((reason) => reason === "negative-gross-capex").length, upperBound);
      return { year, pairs, omitted };
    });
    return { formation: formation.formation, forecastRows: cohort.rows.length, horizons,
      intrinsic: cohort.rows.flatMap(({ ticker, issuerId, terminal }) => terminal ? [{ ticker, issuerId, ...terminal }] : []) };
  });
  const primary = (cohort: typeof details[number]) => cohort.horizons.find(({ year }) => year === spec.target.primaryHorizon)!.pairs;
  const gate = spec.gate;
  const formations = details.map(({ formation, forecastRows, horizons, intrinsic }) => ({ formation, forecastRows,
    horizons: horizons.map(({ year, pairs, omitted }) => ({ year, ...describe(pairs), withheld: Object.fromEntries(
      [...Map.groupBy(Object.values(omitted), (reason) => reason)].map(([reason, rows]) => [reason, rows.length])) })),
    intrinsicDiagnostics: intrinsic.length, largestIntrinsicMoves: intrinsic.toSorted((a, b) =>
      Math.abs(b.intrinsicDeltaPerShare) - Math.abs(a.intrinsicDeltaPerShare)).slice(0, 3) }));
  const blocks = [details.slice(0, 4), details.slice(4)].map((block) => {
    const pairs = block.flatMap(primary);
    const results = describe(pairs);
    const { reference, challenger, normalized, persistence } = results.capex;
    assert.ok(reference && challenger && normalized && persistence);
    const issuerEffects = [...Map.groupBy(pairs, ({ issuerId }) => issuerId)].map(([issuer, cases]) =>
      ({ issuer, improvement: cases.reduce((sum, { capexErrors }) => sum +
        Math.abs(capexErrors.reference) - Math.abs(capexErrors.challenger), 0) }));
    const removed = issuerEffects.sort((a, b) => b.improvement - a.improvement || a.issuer.localeCompare(b.issuer))[0].issuer;
    const sensitivity = describe(pairs.filter(({ issuerId }) => issuerId !== removed));
    const beats = (table: typeof results.capex) => methods.filter((method) => method !== "challenger").every((method) =>
      table.challenger!.mae < table[method]!.mae);
    const gates = {
      beatsBothSimpleControls: challenger.mae < Math.min(normalized.mae, persistence.mae),
      practicalImprovementVsReference: reference.mae - challenger.mae >= gate.minimumBlockMaeImprovementVsReferencePctOfFormationScale,
      p90: challenger.p90 - reference.p90 <= gate.maximumBlockP90RegressionVsReferencePctOfFormationScale,
      medianBias: Math.abs(challenger.medianSigned) - Math.abs(reference.medianSigned) <=
        gate.maximumBlockAbsoluteMedianBiasRegressionVsReferencePctOfFormationScale,
      winsAfterDroppingLargestIssuerImprovement: beats(sensitivity.capex),
    };
    return { start: block[0].formation, end: block.at(-1)!.formation, ...results, gates,
      acquisitionFlagged: describe(pairs.filter(({ materialAcquisition }) => materialAcquisition)),
      dropIssuer: removed, afterDrop: sensitivity };
  });
  const checks = {
    chronology: blocks[0].latestAcceptance! < `${blocks[1].start}T00:00:00.000Z`,
    minimumMatchedIssuers: details.every((cohort) => primary(cohort).length >= gate.minimumMatchedIssuersPerFormation),
    minimumChangedIssuers: details.every((cohort) => primary(cohort).filter(({ changed }) => changed).length >= gate.minimumChangedIssuersPerFormation),
    maximumQuarterRegression: formations.every(({ horizons }) => {
      const capex = horizons.find(({ year }) => year === spec.target.primaryHorizon)!.capex;
      return capex.challenger!.mae - capex.reference!.mae <= gate.maximumQuarterMaeRegressionVsReferencePctOfFormationScale;
    }),
    bothBlockGates: blocks.every((block) => Object.values(block.gates).every(Boolean)),
  };
  return { schemaVersion: 1, trial: spec.trial, scoredAt: new Date().toISOString(), registrationSha256, freezeSha256: sha256(frozenBytes),
    detail: archive(details), formations, blocks, checks, decision: Object.values(checks).every(Boolean) ? "development-pass" : "development-fail" };
}

const [command, config, resultPath, frozenPath] = process.argv.slice(2);
if (!config || !resultPath || (command === "freeze" ? !!frozenPath : command !== "score" || !frozenPath)) {
  throw new Error("Use valuation-research-capex-trial.ts freeze REGISTRATION NEW_FREEZE or score REGISTRATION NEW_SCORE FREEZE.");
}
const bytes = readFileSync(config);
const spec = parse<Spec>(bytes);
assert.ok(spec.schemaVersion === 1 && spec.formations.length === 8 && spec.target.reportedHorizons.join() === "1,3,5" &&
  spec.target.primaryHorizon === 5 && !existsSync(resultPath));
const result = command === "freeze" ? freeze(spec, sha256(bytes)) : score(spec, sha256(bytes), frozenPath);
writeFileSync(resultPath, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
