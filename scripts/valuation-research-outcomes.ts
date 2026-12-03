import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDate, ResearchCalendar, type ExchangeSession } from "./valuation-research-time.ts";
import { holdingWealth, summarizeSelectedWealth, type CorporateAction, type VerifiedQuote } from "./valuation-research-wealth.ts";

type ReturnForecast = {
  irrPct: number | null;
  shareholderIrrPct: number | null;
  productReturnBasis: "Enterprise IRR" | "Equity IRR";
};
export type PilotDecision = {
  securityId: string;
  issuerId: string | null;
  route: string | null;
  lens: string | null;
  forecast: ReturnForecast | null;
  normalizedCashYield: { expectedReturnPct: number } | null;
  flatTypicalReturnPct: number;
};
type PathEvidence = {
  status: "filled" | "verified-unfilled" | "unresolved";
  entry: VerifiedQuote | null;
  actions: CorporateAction[];
  endQuotes: Record<string, VerifiedQuote>;
};
type OutcomeRow = {
  securityId: string;
  reason?: string;
  fromDecision?: PathEvidence;
  fromExecution?: PathEvidence;
  benchmarkGrowthFromExecution?: number;
  terminalClassCorroborated?: boolean;
  documentedBounds?: { lowerNetGrowth: number; upperNetGrowth: number; source: string };
};
type Policy = { wealth: { entryBps: number; exitBps: number; reinvestmentBps: number } };
type Registration = { decisionAt: string; scheduledEntryAt: string; forecastExitAt: string; portfolioExitAt: string;
  fund?: { ticker: string } };
type CashBenchmark = { id: string; convention: "total-return-index"; source: string; levels: VerifiedQuote[] };
type Portfolio = { intended: { securityId: string; weight: number }[] };

const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const readJson = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf-8")) as T;
const parseLine = <T>(bytes: Buffer): T[] => bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as T);

function checked(path: string, expected: string) {
  const bytes = readFileSync(path);
  if (sha256(bytes) !== expected) throw new Error(`Frozen artifact hash mismatch: ${basename(path)}`);
  return bytes;
}

function evaluatePath(securityId: string, path: PathEvidence | undefined,
  entry: string, exit: string, costsBps: Parameters<typeof holdingWealth>[0]["costsBps"], calendar: ResearchCalendar | null,
  cashBenchmark: ReadonlyMap<string, VerifiedQuote> | null): ReturnType<typeof holdingWealth> {
  const benchmarkEnd = cashBenchmark?.get(exit);
  for (const action of path?.actions ?? []) {
    if (action.type !== "exit" || action.session <= entry || action.session > exit) continue;
    const quoted = action.cash?.benchmarkAtReceipt;
    if (quoted && (!benchmarkEnd || cashBenchmark?.get(quoted.session)?.close !== quoted.close)) {
      return { status: "unresolved", reason: "missing-matched-benchmark-at-cash-receipt", gross: null, net: null };
    }
  }
  return holdingWealth({
    securityId, scheduledEntry: entry, scheduledExit: exit, fill: path?.entry ?? null, fillStatus: path?.status ?? "unresolved",
    actions: path?.actions ?? [], endQuotes: new Map(Object.entries(path?.endQuotes ?? {})),
    benchmarkEnd, costsBps, nextSessionAfterReceipt: (date) => {
      if (!calendar || date < calendar.from || date >= calendar.through) return null;
      return calendar.nextSession(date).date;
    },
  });
}

export function summarizeErrors(rows: readonly { forecast: number; actual: number }[]) {
  if (!rows.length) return null;
  const errors = rows.map(({ forecast, actual }) => forecast - actual).sort((a, b) => a - b);
  const middle = Math.floor(errors.length / 2);
  return {
    observations: errors.length,
    maePctPoints: errors.reduce((sum, value) => sum + Math.abs(value), 0) / errors.length,
    signedMeanPctPoints: errors.reduce((sum, value) => sum + value, 0) / errors.length,
    signedMedianPctPoints: errors.length % 2 ? errors[middle] : (errors[middle] + errors[middle - 1]) / 2,
  };
}

export function annualizePilotWealth(growth: number, from: string, through: string) {
  const years = (Date.parse(through) - Date.parse(from)) / (365.2425 * 86_400_000);
  return 100 * (growth ** (1 / years) - 1);
}

export function scoreFrozenPilot(directory: string, registrationFile: string, policyFile: string, outcomeFile: string) {
  const manifestBytes = readFileSync(join(directory, "manifest.json"));
  const manifest = readJson<{ schemaVersion: number; originalHoldings: number; registrationSha256: string;
    policySha256: string; artifacts: Record<string, string> }>(manifestBytes);
  if (manifest.schemaVersion !== 2) throw new Error("Expected a v2 frozen decision ledger.");
  const { decisionAt, scheduledEntryAt, forecastExitAt, portfolioExitAt, fund } =
    readJson<Registration>(checked(registrationFile, manifest.registrationSha256));
  const { wealth: { entryBps, exitBps, reinvestmentBps } } = readJson<Policy>(checked(policyFile, manifest.policySha256));
  const decisions = parseLine<PilotDecision>(checked(join(directory, "decisions.jsonl"), manifest.artifacts["decisions.jsonl"]));
  const portfolios = readJson<Record<string, Portfolio>>(checked(join(directory, "portfolios.json"), manifest.artifacts["portfolios.json"]));
  const outcomeBytes = readFileSync(outcomeFile);
  const outcome = readJson<{ schemaVersion: number; decisionManifestSha256: string; rows: OutcomeRow[];
    exchangeSchedule?: { from: string; through: string; source: string; sessions: ExchangeSession[] };
    cashReinvestmentBenchmark?: CashBenchmark }>(outcomeBytes);
  if (outcome.schemaVersion !== 2 || sha256(manifestBytes) !== outcome.decisionManifestSha256) {
    throw new Error("Outcomes must name the exact v2 decision manifest.");
  }
  const securityIds = new Set(decisions.map(({ securityId }) => securityId));
  const inputs = new Map(outcome.rows.map((row) => [row.securityId, row]));
  if (securityIds.size !== decisions.length || securityIds.size !== manifest.originalHoldings ||
      inputs.size !== outcome.rows.length || [...inputs.keys()].some((id) => !securityIds.has(id))) {
    throw new Error("Duplicate or foreign security in the decision or outcome files.");
  }
  const noCosts = { entry: 0, exit: 0, reinvestment: 0 };
  const useCosts = { entry: entryBps, exit: exitBps, reinvestment: reinvestmentBps };
  const schedule = outcome.exchangeSchedule;
  const calendar = schedule?.source?.trim() ? new ResearchCalendar(schedule.sessions, schedule.from, schedule.through) : null;
  if (calendar) {
    const decision = calendar.session(decisionAt.slice(0, 10));
    const entry = calendar.nextSession(decision.date);
    const expected = [decision, entry, calendar.anniversaryClose(decision.date, 5),
      calendar.anniversaryClose(entry.date, 5)];
    const registered = [decisionAt, scheduledEntryAt, forecastExitAt, portfolioExitAt];
    if (expected.some((close, index) => Date.parse(close.closeAt) !== Date.parse(registered[index]))) {
      throw new Error("Registered return clocks disagree with the official session closes.");
    }
  }
  const track = outcome.cashReinvestmentBenchmark;
  const cashBenchmark = track && new Map(track.levels.map((quote) => [quote.session, quote]));
  if (track && (!fund || track.id !== fund.ticker || track.convention !== "total-return-index" || !track.source?.trim() ||
      cashBenchmark?.size !== track.levels.length || track.levels.some(({ session, close, source }) =>
        !isDate(session) || !Number.isFinite(close) || close <= 0 || !source?.trim()))) {
    throw new Error("Invalid matched total-return benchmark for historical cash proceeds.");
  }
  if (calendar && track) for (const level of track.levels) calendar.session(level.session);
  const session = (at: string) => at.slice(0, 10);
  const rows = decisions.map((decision) => {
    const found = inputs.get(decision.securityId);
    const fromDecision = evaluatePath(decision.securityId, found?.fromDecision, session(decisionAt), session(forecastExitAt),
      noCosts, calendar, cashBenchmark ?? null);
    const fromExecution = evaluatePath(decision.securityId, found?.fromExecution, session(scheduledEntryAt), session(portfolioExitAt),
      useCosts, calendar, cashBenchmark ?? null);
    return {
      securityId: decision.securityId, issuerId: decision.issuerId, route: decision.route, lens: decision.lens,
      fromDecision, fromExecution, reason: found?.reason ?? (found ? null : "missing-outcome-evidence"),
      benchmarkGrowthFromExecution: found?.benchmarkGrowthFromExecution ?? null,
      terminalClassCorroborated: found?.terminalClassCorroborated ?? false,
      executionClose: found?.fromExecution?.entry?.close ?? null,
    };
  });
  const indexed = new Map(rows.map((row) => [row.securityId, row]));
  const execution = new Map(rows.map((row) => [row.securityId, row.fromExecution]));
  const matchedForecastErrors = decisions.flatMap((row) => {
    const actual = indexed.get(row.securityId)?.fromDecision;
    if (actual?.status !== "observed" || row.forecast?.shareholderIrrPct == null ||
        row.normalizedCashYield === null) return [];
    return [{
      actual: annualizePilotWealth(actual.gross, decisionAt, forecastExitAt),
      shareholderForecast: row.forecast.shareholderIrrPct,
      cashYield: row.normalizedCashYield.expectedReturnPct,
      flat: row.flatTypicalReturnPct,
    }];
  });
  const strategies = Object.fromEntries(Object.entries(portfolios).map(([key, { intended }]) => {
    if (intended.some((holding) => !securityIds.has(holding.securityId))) throw new Error(`Unknown security in frozen ${key} weights.`);
    const summary = summarizeSelectedWealth(intended, execution);
    let benchmarkCoverageWeight = 0;
    let benchmarkContribution = 0;
    let boundedWeight = 0;
    let lowerNetGrowth = summary.knownNetContribution;
    let upperNetGrowth = summary.knownNetContribution;
    for (const { securityId, weight } of intended) {
      const benchmarkGrowth = indexed.get(securityId)?.benchmarkGrowthFromExecution;
      if (benchmarkGrowth != null && Number.isFinite(benchmarkGrowth) && benchmarkGrowth >= 0) {
        benchmarkCoverageWeight += weight;
        benchmarkContribution += weight * benchmarkGrowth;
      }
      const result = execution.get(securityId);
      const bounds = inputs.get(securityId)?.documentedBounds;
      if (result?.status === "unresolved" && bounds?.source && Number.isFinite(bounds.lowerNetGrowth) &&
          Number.isFinite(bounds.upperNetGrowth) && bounds.upperNetGrowth >= bounds.lowerNetGrowth && bounds.lowerNetGrowth >= 0) {
        boundedWeight += weight;
        lowerNetGrowth += weight * bounds.lowerNetGrowth;
        upperNetGrowth += weight * bounds.upperNetGrowth;
      }
    }
    const fullBounds = Math.abs(summary.unresolvedWeight - boundedWeight) < 1e-9;
    const benchmarkGrowth = intended.length && Math.abs(benchmarkCoverageWeight - 1) < 1e-9 ? benchmarkContribution : null;
    return [key, {
      intended, ...summary,
      benchmarkCoverageWeight, benchmarkGrowth,
      boundedWeight, documentedNetGrowthBounds: fullBounds ? { lowerNetGrowth, upperNetGrowth } : null,
      missingWeightMeanGrowthForBenchmarkBreakEven: benchmarkGrowth !== null && summary.unresolvedWeight > 0
        ? (benchmarkGrowth - summary.knownNetContribution) / summary.unresolvedWeight : null,
    }];
  }));
  return { schemaVersion: 2, decisionManifestSha256: sha256(manifestBytes), outcomeSha256: sha256(outcomeBytes),
    decisionAt, scheduledEntryAt, forecastExitAt, portfolioExitAt,
    forecastAccuracy: {
      target: "five-year annualized USD shareholder total return from decision close",
      shareholder: summarizeErrors(matchedForecastErrors.map(({ shareholderForecast, actual }) => ({ forecast: shareholderForecast, actual }))),
      cashYield: summarizeErrors(matchedForecastErrors.map(({ cashYield, actual }) => ({ forecast: cashYield, actual }))),
      flat: summarizeErrors(matchedForecastErrors.map(({ flat, actual }) => ({ forecast: flat, actual }))),
      enterpriseIrr: { status: "unscored", reason: "enterprise-cash-flow outcomes required" },
    },
    coverage: {
      originalHoldings: rows.length,
      executionCloses: rows.filter(({ executionClose }) => executionClose !== null).length,
      terminalClassCorroborated: rows.filter(({ terminalClassCorroborated }) => terminalClassCorroborated).length,
      observedDecisionWealth: rows.filter(({ fromDecision }) => fromDecision.status === "observed").length,
      observedExecutionWealth: rows.filter(({ fromExecution }) => fromExecution.status === "observed").length,
      dispositions: Object.fromEntries([...Map.groupBy(rows, ({ reason, fromExecution }) => reason ??
        (fromExecution.status === "observed" ? "observed" : fromExecution.status))].map(([key, items]) => [key, items.length])),
    },
    strategies, rows,
  };
}

if (import.meta.main) {
  const [directory, registration, policy, outcomes, output] = process.argv.slice(2);
  if (!directory || !registration || !policy || !outcomes || !output) throw new Error(
    "Provide the frozen decision directory, registration, policy, outcome evidence, and a new report path.",
  );
  const report = scoreFrozenPilot(directory, registration, policy, outcomes);
  writeFileSync(output, JSON.stringify({ createdAt: new Date().toISOString(), ...report }, null, 2) + "\n", { flag: "wx" });
}
