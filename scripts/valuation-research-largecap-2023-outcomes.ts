import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { AnnualFinancials } from "../src/lib/finance.ts";
import { actualContext, getFiledAmounts, operatingIncomeTag, sameContexts, totalReported,
  type FilingContext } from "./valuation-research-cash-conversion.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { deriveFundamentalForecasts, isSplitBasisSignal, readDoltSplitCsv, scoreFundamentalForecasts } from "./valuation-research-fundamentals.ts";
import { collectSecCheckpoint, createResearchEdgarDownload, type Target } from "./valuation-research-sec-checkpoints.ts";

type Forecast = ReturnType<typeof deriveFundamentalForecasts>;
type Score = ReturnType<typeof scoreFundamentalForecasts>;
type PublicFact = { accn: string; start?: string; end: string; filed: string; val: number };
type PublicFacts = { cik: number; facts: Record<string, Record<string, { units: Record<string, PublicFact[]> }>> };
const [source, output, archived, registration = "research/valuation/largecap-operating-2023q3-registration.json", exportMode, extensionFile] =
  process.argv.slice(2);
const includeCashConversion = exportMode === "--cash-conversion";
const includeCashComponents = exportMode === "--cash-components" || includeCashConversion;
const includeCashDrivers = includeCashComponents || exportMode === "--cash-drivers" || exportMode === "--five-year-cash-drivers";
const includeTrialActuals = exportMode === "--trial-actuals";
const includeFilingCoverage = exportMode === "--cash-filing-coverage";
assert.ok(source && output, "Supply a frozen forecast directory, a new output directory, and optional offline archive and registration paths.");
assert.ok(exportMode === undefined && !extensionFile || ["--issuer-errors", "--cash-drivers", "--cash-components", "--cash-conversion", "--trial-actuals", "--cash-filing-coverage"].includes(exportMode ?? "") && archived && !extensionFile ||
  ["--five-year-extension", "--five-year-cash-drivers"].includes(exportMode ?? "") && archived && extensionFile,
"Use --issuer-errors, --cash-drivers, --cash-components, --cash-conversion, --trial-actuals or --cash-filing-coverage with an offline source archive, or supply the extension registration with --five-year-extension or --five-year-cash-drivers.");
const registry = readFileSync(registration);
const study = JSON.parse(registry.toString("utf8")) as { firstYearAvailabilityThrough: string; thirdYearAvailabilityThrough: string;
  splitArchiveRevision: string; splitArchiveThrough: string; splitArchiveSha256?: string; formationCutoff: { date: string } };
type ForecastHorizon = 1 | 3 | 5;
const schedule: [ForecastHorizon, string][] = [[1, study.firstYearAvailabilityThrough], [3, study.thirdYearAvailabilityThrough]];
let extension: { sha256: string; minimumMatched: number; forecastSha256: string; registeredAt: string } | undefined;
if (extensionFile) {
  const bytes = readFileSync(extensionFile);
  const settings = JSON.parse(bytes.toString("utf8"));
  assert.equal(settings.schemaVersion, 1);
  assert.equal(settings.baseRegistrationSha256, sha256(registry));
  const baseFreeze = readFileSync(registration.replace(/-registration\.json$/, "-freeze.json"));
  assert.equal(settings.baseFreezeSha256, sha256(baseFreeze));
  const custody = readFileSync("research/valuation/history.json");
  assert.equal(settings.custodyIndexSha256, sha256(custody));
  const reservations = Object.values(JSON.parse(custody.toString("utf8")).reservations) as { status: string; through: string }[];
  assert.ok(reservations.every(({ status, through }) => status === "spent" || through < study.formationCutoff.date),
    "The extension must follow all active reservation windows.");
  const fund = basename(source).replace(/-freeze$/, "");
  assert.ok(settings.funds.includes(fund));
  const forecastSha256 = JSON.parse(baseFreeze.toString("utf8")).formations[fund].forecastSha256;
  assert.deepEqual(settings.horizons, [1, 3, 5]);
  assert.match(settings.fifthYearAvailabilityThrough, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Number.isSafeInteger(settings.minimumMatchedIssuersPerCapitalizationBand) && settings.minimumMatchedIssuersPerCapitalizationBand > 0);
  schedule.push([5, settings.fifthYearAvailabilityThrough]);
  extension = { sha256: sha256(bytes), minimumMatched: settings.minimumMatchedIssuersPerCapitalizationBand,
    forecastSha256, registeredAt: settings.registeredAt };
}
const receiptBytes = readFileSync(join(source, "receipt.json"));
const freezeReceipt = JSON.parse(receiptBytes.toString("utf8")) as { registrationSha256: string; forecastSha256: string };
const frozenBytes = readFileSync(join(source, "fundamental-forecasts.json"));
assert.equal(sha256(registry), freezeReceipt.registrationSha256);
assert.equal(sha256(frozenBytes), freezeReceipt.forecastSha256);
const freeze = JSON.parse(frozenBytes.toString("utf8")) as Forecast;
assert.equal(freeze.decisionDate, study.formationCutoff.date);
if (extension) {
  assert.equal(sha256(frozenBytes), extension.forecastSha256);
  assert.ok(Date.parse(freeze.createdAt) < Date.parse(extension.registeredAt) && Date.parse(extension.registeredAt) <= Date.now());
}
const targets = freeze.rows.flatMap(({ anchor, securityId, issuerId, ticker }): (Target & { ticker: string })[] =>
  anchor && issuerId && ticker ? [{ securityId, issuerId, anchor, ticker }] : []);
const targetByIssuer = new Map(targets.map((target) => [target.issuerId, target]));
assert.equal(new Set(targets.map(({ ticker }) => ticker)).size, targets.length);
assert.equal(targetByIssuer.size, targets.length);
assert.ok(targets.length && targets.every(({ ticker }) => /^[A-Z0-9.\-]+$/.test(ticker)));
mkdirSync(output, { recursive: true });
const cache = join(output, "outcome-objects");
mkdirSync(cache, { recursive: true });
const market = join(output, "market-objects");
mkdirSync(market, { recursive: true });
const edgar = createResearchEdgarDownload(process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com");
const splitArchiveUrl = `https://www.dolthub.com/csv/post-no-preference/stocks/${study.splitArchiveRevision}/split`;
const splitFile = join(market, "split-vintage.csv");
const splitBytes = readFileSync(archived ? join(archived, "market-objects", "split-vintage.csv") :
  existsSync(splitFile) ? splitFile : join(source, "..", "split-vintage.csv"));
const splitArchiveSha256 = sha256(splitBytes);
if (study.splitArchiveSha256) assert.equal(splitArchiveSha256, study.splitArchiveSha256);
const splitRows = readDoltSplitCsv(splitBytes);
assert.ok(splitRows.some(({ ex_date }) => ex_date === study.splitArchiveThrough));
if (!existsSync(splitFile)) writeFileSync(splitFile, splitBytes, { flag: "wx" });
const scores = new Map<ForecastHorizon, Score>();
const filingDispositions = new Map<ForecastHorizon, Map<string, string>>();
const collectionPins: Record<string, string> = {};
const sourcePins: Record<string, string> = {};
const easternOffset = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" });
for (const [horizon, through] of schedule) {
  const throughSplit = [through, study.splitArchiveThrough].sort()[0];
  const dir = join(output, `year-${horizon}`);
  mkdirSync(dir);
  const offset = easternOffset.formatToParts(new Date(`${through}T12:00:00Z`)).find(({ type }) => type === "timeZoneName")?.value;
  assert.match(offset ?? "", /^GMT[+-]\d{2}:\d{2}$/);
  const observedAt = `${through}T23:59:59.999${offset!.slice(3)}`;
  const filedFlags = new Set<string>();
  const outcome = await collectSecCheckpoint({
    targets, horizon, formationDate: freeze.decisionDate, observedAt, directory: dir,
    async download(endpoint) {
      const name = `${sha256(endpoint)}.gz`;
      const file = join(cache, name);
      let raw: Buffer;
      if (archived || existsSync(file)) raw = gunzipSync(readFileSync(archived ? join(archived, "outcome-objects", name) : file));
      else {
        raw = await edgar(endpoint);
        writeFileSync(file, gzipSync(raw), { flag: "wx" });
      }
      const digest = sha256(raw);
      assert.ok(sourcePins[endpoint] === undefined || sourcePins[endpoint] === digest);
      sourcePins[endpoint] = digest;
      if (endpoint.startsWith("/api/")) {
        const document = JSON.parse(raw.toString("utf8")) as PublicFacts;
        const issuer = endpoint.match(/CIK(\d{10})\.json$/)![1];
        for (const taxonomy of Object.values(document.facts)) for (const [tag, series] of Object.entries(taxonomy)) {
          if (!/Split.*ConversionRatio/.test(tag)) continue;
          if (Object.values(series.units).some((rows) => rows.some(({ end, filed, val }) =>
            end > freeze.decisionDate && end <= through && filed <= through && val > 0 && val !== 1))) filedFlags.add(issuer);
        }
      }
      return raw;
    },
  });
  const accessFailure = outcome.receipt.find(({ detail }) => detail && /EDGAR (throttled|denied access)|SEC HTTP (403|429)\b/.test(detail));
  assert.ok(!accessFailure, accessFailure?.detail);
  if (includeFilingCoverage) {
    filingDispositions.set(horizon, new Map(outcome.receipt.map(({ issuerId, status }) => [issuerId, status])));
  }
  const available = new Map(outcome.rows.map(({ securityId, actuals }) => [securityId, actuals!]));
  const marketFlags = new Set(splitRows.filter((row) => row.ex_date > freeze.decisionDate &&
    row.ex_date <= throughSplit && isSplitBasisSignal(row)).map(({ act_symbol }) => act_symbol));
  const stable = targets.filter(({ issuerId, ticker }) => !filedFlags.has(issuerId) && !marketFlags.has(ticker));
  assert.ok(stable.length > 0);
  const splitArchiveCsv = { sha256: splitArchiveSha256, eligibleTickers: stable.map(({ ticker }) => ticker).sort() };
  const receipt = encode({
    decisionLedgerSha256: freeze.decisionLedgerSha256, observedAt, issuerStatuses: outcome.issuerStatuses,
    marketFlags: [...marketFlags].sort(), filedFlags: [...filedFlags].sort(), splitArchiveCsv,
    results: Object.fromEntries(outcome.receipt.map((issuer) => {
      const security = targetByIssuer.get(issuer.issuerId)!.securityId;
      const actuals = available.get(security);
      return [issuer.issuerId, { ...issuer, status: actuals ? "available" : issuer.status,
        sources: actuals?.filings.map(({ name }) => name) ?? [], attachments: actuals ?? null }];
    })),
  });
  writeFileSync(join(dir, "receipts.json"), receipt, { flag: "wx" });
  collectionPins[horizon] = sha256(receipt);
  const policy = join(dir, "reconciliation-policy.json");
  writeFileSync(policy, encode({ schemaVersion: 1, outcomeAvailabilityThrough: through, splitArchiveThrough: throughSplit,
    splitArchiveRevision: study.splitArchiveRevision, splitArchiveCsv, excludeSplitRows: [], filedShareScales: [] }), { flag: "wx" });
  const forecasts = join(dir, "forecasts.json");
  writeFileSync(forecasts, encode({ ...freeze, rows: freeze.rows.map(({ paths, ...row }) =>
    ({ ...row, paths: paths.filter((path) => path.horizon === horizon) })) }), { flag: "wx" });
  scores.set(horizon, scoreFundamentalForecasts(forecasts, dir, dir, market, policy));
}

function cashErrors(score: Score, horizon: ForecastHorizon) {
  return new Map(score.rows.flatMap(({ securityId, issuerId, actuals, paths, anchor }) => {
    const [path] = paths;
    const actual = actuals.find((actual) => actual.horizon === horizon)?.cashFlowPerFormationShare;
    if (!issuerId || !anchor || !path || actual == null || anchor.revenuePerShare === null || anchor.revenuePerShare <= 0 ||
        path.forecastCash === null || path.persistenceCash === null || path.normalizedCash === null) return [];
    const scale = 100 / anchor.revenuePerShare;
    return [[issuerId, { incumbent: scale * Math.abs(path.forecastCash - actual),
      persistence: scale * Math.abs(path.persistenceCash - actual), normalized: scale * Math.abs(path.normalizedCash - actual),
      ...(includeTrialActuals ? { securityId, actualCash: actual } : {}) }] as const];
  }));
}

function cashFilingCoverage(score: Score, horizon: ForecastHorizon) {
  return score.rows.flatMap(({ issuerId, anchor, paths, actuals, separateWithholding }) => {
    const path = paths.find((step) => step.horizon === horizon);
    if (!issuerId || !anchor?.revenuePerShare || anchor.revenuePerShare <= 0 || !path ||
        ![path.forecastCash, path.persistenceCash, path.normalizedCash].every(Number.isFinite)) return [];
    const actual = actuals.find((step) => step.horizon === horizon);
    const realized = actual?.cashFlowPerFormationShare ?? null;
    const scopeBreak = !!actual && (("scopeChanged" in actual && actual.scopeChanged) ||
      ("shareWithholding" in actual && actual.shareWithholding === "documented-per-share-scope-change"));
    const filingStatus = separateWithholding === "missing-sec-catalog" ? filingDispositions.get(horizon)?.get(issuerId) : undefined;
    const withholding = realized !== null ? null : filingStatus ?? separateWithholding ?? actual?.reason ??
      (actual && "shareWithholding" in actual ? actual.shareWithholding : null) ?? "missing-required-as-filed-fact";
    const scale = 100 / anchor.revenuePerShare;
    return [{ issuerId, scopeBreak, withholding, actual: realized === null ? null : scale * realized,
      incumbent: scale * path.forecastCash!, persistence: scale * path.persistenceCash!, normalized: scale * path.normalizedCash! }];
  });
}

const one = cashErrors(scores.get(1)!, 1);
const three = cashErrors(scores.get(3)!, 3);
const paired = new Map(schedule.map(([horizon]) => [horizon, horizon === 1 ? one : horizon === 3 ? three : cashErrors(scores.get(horizon)!, horizon)]));
const samples = [...paired.values()];
const common = [...one.keys()].filter((issuer) => samples.every((sample) => sample.has(issuer)));
assert.ok(common.length > 1);

type FormationFact = FilingContext & { tag: string; unit: string; value: number };
type CashBasis = Pick<AnnualFinancials, "revenue" | "operatingCashFlow" | "capex" | "sbc" | "operatingIncome"> & {
  evidence?: Partial<Record<"revenue" | "operatingCashFlow" | "operatingIncome", FormationFact[]>>;
};
const capitalTag = "IncreaseDecreaseInOperatingCapital";
const diagnosticsSources = new Map<string, PublicFacts>();

function cashConversionChanges(issuer: string, formation: CashBasis, actual: Score["rows"][number]["actuals"][number],
  realizedRevenue: number, operatingCashMarginChange: number) {
  const origin = formation.evidence;
  const baseRevenue = origin?.revenue ?? [];
  const baseOperatingCash = origin?.operatingCashFlow ?? [];
  const baseOperatingIncome = origin?.operatingIncome ?? [];
  const reportedRevenue = actual.facts?.revenue?.map(actualContext) ?? [];
  const reportedOperatingCash = actual.facts?.operatingCashFlow?.map(actualContext) ?? [];
  if (!sameContexts(baseRevenue, baseOperatingCash) || !sameContexts(reportedRevenue, reportedOperatingCash)) {
    return { status: "unaligned-operating-cash-and-revenue", formationWorkingCapitalTagged: false, outcomeWorkingCapitalTagged: false };
  }

  let company = diagnosticsSources.get(issuer);
  if (!company) {
    assert.ok(archived, "Cash conversion diagnostics use the frozen SEC archive.");
    const endpoint = `/api/xbrl/companyfacts/CIK${issuer}.json`;
    const raw = gunzipSync(readFileSync(join(archived, "outcome-objects", sha256(endpoint) + ".gz")));
    assert.equal(sha256(raw), sourcePins[endpoint]);
    company = JSON.parse(raw.toString("utf8")) as PublicFacts;
    assert.equal(String(company.cik).padStart(10, "0"), issuer);
    diagnosticsSources.set(issuer, company);
  }

  const support = {
    formationWorkingCapitalTagged: getFiledAmounts(company, capitalTag, baseOperatingCash).every((value) => value !== null),
    outcomeWorkingCapitalTagged: getFiledAmounts(company, capitalTag, reportedOperatingCash).every((value) => value !== null),
  };
  if (formation.operatingIncome == null || !sameContexts(baseOperatingCash, baseOperatingIncome) ||
      !baseOperatingIncome.every(({ tag, unit }) => tag === operatingIncomeTag && unit === "USD")) {
    return { status: "formation-operating-income-unavailable", ...support };
  }
  const realizedOperatingIncome = getFiledAmounts(company, operatingIncomeTag, reportedOperatingCash);
  if (!realizedOperatingIncome.every((value) => value !== null)) return { status: "outcome-operating-income-unavailable", ...support };
  assert.ok(Math.abs(totalReported(baseOperatingIncome.map(({ value }) => value)) - formation.operatingIncome) < 1e-8);
  const operatingIncome = 100 * (totalReported(realizedOperatingIncome) / realizedRevenue - formation.operatingIncome / formation.revenue);
  const cashConversionResidual = operatingCashMarginChange - operatingIncome;
  return { status: "matched", operatingIncome, cashConversionResidual, operatingCashMarginChange, ...support };
}

function cashComponentChanges(formation: CashBasis, outcome: Score["rows"][number]["actuals"][number],
  realizedRevenue: number, realizedMargin: number, forecastMargin: number) {
  const readAmount = (field: "operatingCashFlow" | "capex" | "stockCompensation") => {
    const facts = outcome.facts?.[field];
    assert.ok(facts && facts.length === (outcome.mode === "TTM" ? 3 : 1));
    return facts.reduce((sum, { val }, index) => sum + (index === 2 ? -1 : 1) *
      (field === "operatingCashFlow" ? val : Math.abs(val)), 0) / 1e6;
  };
  const operatingCashFlow = readAmount("operatingCashFlow");
  const capex = readAmount("capex");
  const sbc = readAmount("stockCompensation");
  assert.ok(Math.abs((operatingCashFlow - capex - sbc) / realizedRevenue - realizedMargin) < 1e-10);
  const marginChanges = {
    operatingCashFlow: 100 * (operatingCashFlow / realizedRevenue - formation.operatingCashFlow / formation.revenue),
    capitalExpenditure: 100 * (formation.capex / formation.revenue - capex / realizedRevenue),
    stockCompensation: 100 * (formation.sbc / formation.revenue - sbc / realizedRevenue),
  };
  const forecastChange = 100 * (forecastMargin - (formation.operatingCashFlow - formation.capex - formation.sbc) / formation.revenue);
  const forecastError = 100 * (forecastMargin - realizedMargin);
  assert.ok(Math.abs(forecastChange - Object.values(marginChanges).reduce((sum, change) => sum + change, 0) - forecastError) < 1e-10);
  return { forecastError, forecastChange, marginChanges };
}

function cashDrivers() {
  const projectedShares = new Map<string, number>();
  const localPolicy = join(source, "fundamental-policy.json");
  const evidencePath = join(source, "evidence.jsonl");
  const formationCashBySecurity = new Map<string, CashBasis>();
  if (includeCashComponents) {
    const evidence = readFileSync(evidencePath);
    assert.equal(sha256(evidence), freeze.formationEvidenceSha256);
    for (const line of evidence.toString("utf8").trim().split("\n")) {
      const { securityId, annuals } = JSON.parse(line) as { securityId: string; annuals: CashBasis[] };
      const formation = annuals.at(-1);
      if (formation) formationCashBySecurity.set(securityId, formation);
    }
  }
  const replay = deriveFundamentalForecasts(source, evidencePath,
    existsSync(localPolicy) ? localPolicy : join(source, "format-policy.json"), (securityId, horizon, { dilutedShares }) => {
      projectedShares.set(`${securityId}:${horizon}`, dilutedShares);
    });
  assert.equal(replay.sourceSha256["src/lib/finance.ts"], freeze.sourceSha256["src/lib/finance.ts"]);
  assert.equal(replay.policySha256, freeze.policySha256);
  assert.equal(replay.rows.length, freeze.rows.length);
  const atScoredHorizons = ({ paths, ...row }: Forecast["rows"][number]) => ({ ...row, paths: paths.filter(({ horizon }) => paired.has(horizon)) });
  for (const [index, row] of replay.rows.entries()) {
    assert.deepEqual(atScoredHorizons(row), atScoredHorizons(freeze.rows[index]), row.securityId);
  }
  const matched = new Set(common);
  function driversAt(horizon: ForecastHorizon) {
    return new Map(scores.get(horizon)!.rows.flatMap(({ securityId, issuerId, actuals, paths, anchor }) => {
      if (!issuerId || !matched.has(issuerId)) return [];
      const [path] = paths;
      const actual = actuals.find((result) => result.horizon === horizon);
      const scale = anchor?.revenuePerShare;
      const forecastShares = projectedShares.get(`${securityId}:${horizon}`);
      const realizedShares = actual?.actualSharesInFormationUnits;
      const realizedRevenue = actual?.revenue;
      const realizedCash = actual?.cashFlowPerFormationShare;
      assert.ok(scale && scale > 0 && forecastShares && forecastShares > 0 && realizedShares && realizedShares > 0);
      assert.ok(path.forecastRevenue && path.forecastRevenue > 0 && realizedRevenue && realizedRevenue > 0);
      assert.ok(path.forecastCash != null && realizedCash != null);
      const forecastMargin = path.forecastCash * forecastShares / path.forecastRevenue;
      const realizedMargin = realizedCash * realizedShares / realizedRevenue;
      const error = (cash: number) => 100 * Math.abs(cash - realizedCash) / scale;
      const baseline = error(path.forecastRevenue * forecastMargin / forecastShares);
      assert.ok(Math.abs(baseline - paired.get(horizon)!.get(issuerId)!.incumbent) < 1e-10);
      const drivers = { actualRevenue: error(realizedRevenue * forecastMargin / forecastShares),
        actualNetCashMargin: error(path.forecastRevenue * realizedMargin / forecastShares),
        actualDilutedShares: error(path.forecastRevenue * forecastMargin / realizedShares) };
      if (!includeCashComponents) return [[issuerId, drivers] as const];
      const formation = formationCashBySecurity.get(securityId);
      assert.ok(formation && formation.revenue === anchor.revenue && anchor.shares && path.persistenceCash != null && actual);
      assert.ok(Math.abs((formation.operatingCashFlow - formation.capex - formation.sbc) - path.persistenceCash * anchor.shares) < 1e-8);
      const cashComponents = cashComponentChanges(formation, actual, realizedRevenue, realizedMargin, forecastMargin);
      return [[issuerId, { ...drivers, cashComponents, ...(includeCashConversion ? {
        cashConversion: cashConversionChanges(issuerId, formation, actual, realizedRevenue, cashComponents.marginChanges.operatingCashFlow),
      } : {}) }] as const];
    }));
  }
  return new Map(schedule.map(([horizon]) => [horizon, driversAt(horizon)]));
}

function matched(errors: typeof one) {
  const aggregate = { incumbent: 0, persistence: 0, normalized: 0 };
  const rows = common.map((issuer) => errors.get(issuer)!);
  for (const row of rows) for (const model of Object.keys(aggregate) as (keyof typeof aggregate)[]) aggregate[model] += row[model];
  return { issuers: rows.length, incumbent: aggregate.incumbent / rows.length, persistence: aggregate.persistence / rows.length,
    normalized: aggregate.normalized / rows.length, leaveOneOutPersistenceWins: rows.filter((row) =>
      aggregate.persistence - row.persistence < aggregate.incumbent - row.incumbent).length };
}
const report = {
  scope: study.formationCutoff, forecastReceiptSha256: sha256(receiptBytes), collectionPins,
  sourcePins: Object.fromEntries(Object.entries(sourcePins).sort(([a], [b]) => a.localeCompare(b))),
  splitScreen: { source: splitArchiveUrl, sha256: splitArchiveSha256, rows: splitRows.length, through: study.splitArchiveThrough },
  distinctModeledIssuers: targets.length,
  ...(extension ? { fiveYearRegistrationSha256: extension.sha256, countAllHorizons: common.length,
    clearsMatchedCoverageFloor: common.length >= extension.minimumMatched } : { countBothHorizons: common.length }),
  horizons: schedule.map(([horizon]) => {
    const score = scores.get(horizon)!;
    const { metrics } = score.aggregate.find((row) => row.horizon === horizon)!;
    const errors = paired.get(horizon)!;
    assert.equal(errors.size, metrics["cash-flow-per-share"].pairedRows);
    return { horizon, metrics, matchedCash: matched(errors), scoreSha256: sha256(encode({ ...score, createdAt: null })) };
  }),
};
if (archived) {
  const original = JSON.parse(readFileSync(join(archived, "score.json"), "utf8")) as typeof report;
  if (extension) {
    assert.equal(original.forecastReceiptSha256, report.forecastReceiptSha256);
    assert.deepEqual(original.splitScreen, report.splitScreen);
    for (const [index, review] of report.horizons.slice(0, 2).entries()) {
      const { horizon, metrics, scoreSha256 } = original.horizons[index];
      assert.deepEqual({ horizon: review.horizon, metrics: review.metrics, scoreSha256: review.scoreSha256 }, { horizon, metrics, scoreSha256 });
      assert.equal(original.collectionPins[horizon], report.collectionPins[horizon]);
    }
  } else assert.deepEqual(report, original);
}
const drivers = includeCashDrivers ? cashDrivers() : null;
writeFileSync(join(output, "score.json"), encode(report), { flag: "wx" });
if (exportMode === "--issuer-errors" || includeCashDrivers || includeTrialActuals || includeFilingCoverage || extension) {
  const issuerRows = (horizon: ForecastHorizon) => common.map((issuerId) => ({ issuerId, ...paired.get(horizon)!.get(issuerId)!,
    ...(drivers ? { drivers: drivers.get(horizon)!.get(issuerId)! } : {}) }));
  const coverage = (horizon: ForecastHorizon) => {
    const rows = cashFilingCoverage(scores.get(horizon)!, horizon);
    assert.equal(rows.filter(({ actual }) => actual !== null).length, paired.get(horizon)!.size);
    return rows;
  };
  writeFileSync(join(output, "issuer-errors.json"), encode({
    oneYear: issuerRows(1), threeYears: issuerRows(3), ...(extension ? { fiveYears: issuerRows(5) } : {}),
    ...(includeFilingCoverage ? { filingCoverage: { oneYear: coverage(1), threeYears: coverage(3) } } : {}),
  }), { flag: "wx" });
}
console.log(encode({ modeled: targets.length, cashOneYear: one.size, cashThreeYears: three.size,
  ...(extension ? { cashFiveYears: paired.get(5)!.size } : {}), common: common.length }));
