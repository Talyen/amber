import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readNportValuations } from "./valuation-research-roster.ts";
import { holdingWealth, type CorporateAction, type VerifiedQuote } from "./valuation-research-wealth.ts";

type RawClose = { act_symbol: string; date: string; close: string | null; volume: string | null };
type RawDividend = Omit<RawClose, "date"> & { ex_date: string; amount: string };
type RawSplit = { act_symbol: string; ex_date: string; to_factor: string; for_factor: string };
type Decision = { securityId: string; ticker: string | null; decisionPrice: number | null };
type ReviewedCase = {
  ticker: string; kind: "continuing" | "cash-entitlement" | "canceled"; sources: string[];
  dividendOverrides?: Record<string, number>;
  verifiedSplit?: { session: string; newPerOld: number };
  cashEntitlement?: { session: string; dollarsPerOld: number };
  canceledAt?: string;
};

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;

export function reconcilePublicOutcomes(input: string, decisionDir: string, studyDir: string) {
  const registration = parse<{ decisionAt: string; scheduledEntryAt: string; forecastExitAt: string; portfolioExitAt: string }>(
    readFileSync(join(studyDir, "registration.json")));
  const { decisionQuote: { revision } } = parse<{ decisionQuote: { revision: string } }>(readFileSync(join(studyDir, "policy.json")));
  const casesFile = readFileSync(join(studyDir, "outcome-cases.json"));
  const casebook = parse<{ terminalHoldings: { date: string; sha256: string; source: string }; cases: Record<string, ReviewedCase> }>(casesFile);
  const manifestFile = readFileSync(join(decisionDir, "manifest.json"));
  const manifest = parse<{ originalHoldings: number; artifacts: Record<string, string> }>(manifestFile);
  const decisionFile = readFileSync(join(decisionDir, "decisions.jsonl"));
  if (digest(decisionFile) !== manifest.artifacts["decisions.jsonl"]) throw new Error("Pilot decisions do not match the freeze.");
  const decisions = decisionFile.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as Decision);
  if (decisions.length !== manifest.originalHoldings ||
      new Set(decisions.map(({ securityId }) => securityId)).size !== decisions.length) throw new Error("Invalid pilot roster.");
  const available = readdirSync(input);
  const xmlName = available.find((name) => name.startsWith(casebook.terminalHoldings.date) && name.endsWith(".xml"));
  if (!xmlName) throw new Error("Missing terminal holdings schedule.");
  const xml = readFileSync(join(input, xmlName));
  if (digest(xml) !== casebook.terminalHoldings.sha256) throw new Error("Terminal holdings schedule hash mismatch.");
  const { roster, levelOneUsdMarks } = readNportValuations(xml.toString("utf8"));
  if (roster.period !== casebook.terminalHoldings.date) throw new Error("Terminal holdings date mismatch.");

  const source = `DoltHub post-no-preference/stocks at ${revision}`;
  const sourceHashes: Record<string, string> = {};
  const load = <T>(prefix: string) => {
    const filenames = available.filter((name) => new RegExp(`^${prefix}-\\d{2}\\.json$`).test(name)).sort();
    return filenames.flatMap((name) => {
      const bytes = readFileSync(join(input, name));
      const file = parse<{ query_execution_status: string; sql_query: string; rows: T[] }>(bytes);
      if (file.query_execution_status !== "Success" || !file.sql_query.includes(`AS OF '${revision}'`) ||
          !Array.isArray(file.rows) || file.rows.length >= 500) throw new Error(`Invalid market result ${name}`);
      sourceHashes[name] = digest(bytes);
      return file.rows;
    });
  };
  const closes = new Map(load<RawClose>("closes").map((row) => [`${row.act_symbol}/${row.date}`, row]));
  const dividendRows = Map.groupBy(load<RawDividend>("dividends"), (row) => row.act_symbol);
  const splitRows = Map.groupBy(load<RawSplit>("splits"), (row) => row.act_symbol);
  const quote = (row: Pick<RawClose, "close" | "volume"> | undefined, session: string): VerifiedQuote | null => {
    const close = Number(row?.close);
    return close > 0 && Number(row?.volume) > 0 ? { session, close, source } : null;
  };
  const close = (ticker: string, date: string) => quote(closes.get(`${ticker}/${date}`), date);
  const eventActions = (ticker: string, securityId: string, reviewed?: ReviewedCase): CorporateAction[] | null => {
    const splits = splitRows.get(ticker) ?? [];
    // The archive gave split-adjusted dividends against raw prices for AAPL.
    // Changes in share units need a case-specific reconciliation.
    if (splits.length) {
      const observed = splits[0];
      const actual = Number(observed.to_factor) / Number(observed.for_factor);
      if (splits.length !== 1 || reviewed?.verifiedSplit?.session !== observed.ex_date ||
          reviewed.verifiedSplit.newPerOld !== actual) return null;
    } else if (reviewed?.verifiedSplit) return null;
    const results: CorporateAction[] = splits.map((event) => ({
      type: "split", session: event.ex_date, securityId,
      newPerOld: Number(event.to_factor) / Number(event.for_factor), source: reviewed?.sources.join(" | ") || source,
    }));
    for (const event of dividendRows.get(ticker) ?? []) {
      const reinvestAt = quote(event, event.ex_date);
      if (!reinvestAt) return null;
      const override = reviewed?.dividendOverrides?.[event.ex_date];
      const amount = override ?? Number(event.amount);
      if (!Number.isFinite(amount) || amount < 0) return null;
      if (reviewed?.verifiedSplit && event.ex_date < reviewed.verifiedSplit.session && override === undefined) return null;
      results.push({ type: "dividend", session: event.ex_date, securityId, amount, reinvestAt,
        source: override !== undefined ? reviewed!.sources.join(" | ") : source });
    }
    return results.sort((a, b) => a.session.localeCompare(b.session) ||
      Number(b.type === "split") - Number(a.type === "split"));
  };
  const date = (instant: string) => instant.slice(0, 10);
  const decisionDate = date(registration.decisionAt);
  const entryDate = date(registration.scheduledEntryAt);
  const forecastExit = date(registration.forecastExitAt);
  const portfolioExit = date(registration.portfolioExitAt);
  const benchmarkEntry = close("SPY", entryDate);
  const benchmarkEnd = close("SPY", portfolioExit);
  const benchmarkActions = eventActions("SPY", "SPY");
  const benchmark = benchmarkEntry && benchmarkEnd && benchmarkActions ? holdingWealth({
    securityId: "SPY", scheduledEntry: entryDate, scheduledExit: portfolioExit, fillStatus: "filled", fill: benchmarkEntry,
    actions: benchmarkActions, endQuotes: new Map([["SPY", benchmarkEnd]]), costsBps: { entry: 0, exit: 0, reinvestment: 0 },
  }) : null;
  const fromExecutionBenchmark = benchmark?.status === "observed" ? benchmark.gross : undefined;
  const rows = decisions.map((decision) => {
    const { securityId, ticker, decisionPrice } = decision;
    if (!ticker || !decisionPrice) return { securityId, reason: "unreconciled-decision-security" };
    const reviewed = casebook.cases[securityId];
    if (reviewed && reviewed.ticker !== ticker) throw new Error(`Reviewed outcome case ticker mismatch: ${securityId}`);
    const execution = close(ticker, entryDate);
    const common = { securityId, ticker, benchmarkGrowthFromExecution: fromExecutionBenchmark };
    const fromExecution = { status: execution ? "filled" : "unresolved", entry: execution, actions: [], endQuotes: {} };
    const terminalMark = levelOneUsdMarks.get(securityId);
    const atForecastExit = close(ticker, forecastExit);
    const terminalClassCorroborated = atForecastExit !== null && terminalMark !== undefined &&
      Math.abs(atForecastExit.close - terminalMark) <= 0.01000001;
    if (reviewed?.kind === "cash-entitlement") return {
      ...common, fromExecution, terminalClassCorroborated,
      reason: "cash-consideration-verified-settlement-timing-unresolved",
      cashEntitlement: reviewed.cashEntitlement, primarySources: reviewed.sources,
    };
    if (!reviewed) return { ...common, fromExecution, terminalClassCorroborated,
      reason: execution ? "corporate-action-chain-unreviewed" : "missing-entry-close" };
    const actions = eventActions(ticker, securityId, reviewed);
    if (!actions) return { ...common, fromExecution, terminalClassCorroborated, reason: "unreconciled-action-source" };
    if (reviewed.kind === "canceled" && reviewed.canceledAt) actions.push({
      type: "exit", session: reviewed.canceledAt, securityId, closedWithoutRecovery: true, source: reviewed.sources[0],
    });
    const atPortfolioExit = close(ticker, portfolioExit);
    const complete = reviewed.kind === "canceled" || terminalClassCorroborated;
    return { ...common, terminalClassCorroborated, primarySources: reviewed.sources,
      reason: complete ? null : "ending-security-unverified",
      fromDecision: {
        status: "filled", entry: { session: decisionDate, close: decisionPrice, source: "Frozen decision ledger" },
        actions, endQuotes: atForecastExit && complete ? { [securityId]: atForecastExit } : {},
      },
      fromExecution: {
        ...fromExecution, actions, endQuotes: atPortfolioExit && complete ? { [securityId]: atPortfolioExit } : {},
      },
    };
  });
  return {
    schemaVersion: 2, decisionManifestSha256: digest(manifestFile), outcomeCasesSha256: digest(casesFile),
    marketSource: source, marketArtifacts: sourceHashes, terminalHoldingsSha256: digest(xml), rows,
  };
}

if (import.meta.main) {
  const [input, decisionDir, studyDir, output] = process.argv.slice(2);
  if (!input || !decisionDir || !studyDir || !output) throw new Error(
    "Provide the public market archive, frozen decision directory, pilot registration directory, and a new outcome file.",
  );
  const result = reconcilePublicOutcomes(input, decisionDir, studyDir);
  writeFileSync(output, JSON.stringify({ ...result, createdAt: new Date().toISOString() }, null, 2) + "\n", { flag: "wx" });
}
