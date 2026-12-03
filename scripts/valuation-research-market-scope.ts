import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";

const root = "research/valuation";
const objects = ".valuation-backtest/snapshots/objects";
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function json<T>(file: string, expected?: string): { data: T; sha256: string } {
  const raw = readFileSync(file);
  const sha256 = sha(raw);
  if (expected !== undefined && expected !== sha256) throw new Error(`Changed evidence: ${file}`);
  return { data: JSON.parse(raw.toString()) as T, sha256 };
}

type Holding = { row?: number; securityId?: string; name: string; asset?: string; disposition?: string;
  cusip?: string; isin?: string };
type FundSource = { ticker: string; holdingsDate: string; holdingsAccession: string;
  holdingsAcceptedAt: string; holdingsSource: string; holdingsSha256: string };
type Roster = { rows: Holding[]; originalHoldings: number; publishedAt?: string; accession?: string;
  holdingsDate?: string; period?: string; source?: string; filingSha256?: string; inputSha256?: string };
type Registration = { decisionAt?: string; formationAt?: string; scheduledEntryAt: string;
  forecastExitAt?: string; fiveYearForecastCloseAt?: string; portfolioExitAt?: string;
  fiveYearExecutionCloseAt?: string; fund?: FundSource; roster: string | { path: string; sha256: string };
  rosterSha256?: string };
type Freeze = { registrationSha256?: string; registration?: { sha256: string };
  rosterSha256?: string; roster?: { sha256: string }; artifacts: Record<string, string | { sha256: string }> };
type Decision = { securityId: string; rosterRow?: number; issuerId?: string | null; name: string;
  ticker?: string | null; decisionAt: string; scheduledEntryAt: string; decisionPrice?: number | null;
  forecast?: unknown };

type Window = { from: string; through: string };
type Formation = { id: string; directory: string; formation: Window; exit: Window;
  previousPortfolioExitAt?: string };

function census() {
  const rulePath = join(root, "market-expansion-registration.json");
  const { data: rule, sha256: rulesSha } = json<{
    sources: string[]; closed: string[]; earlyCloses: string[]; formations: Formation[];
    sizeBucket: string; benchmark: string; horizonYears: number; requiredDelivery: string[];
  }>(rulePath);
  const inventory = json<{ verifiedFormations: string[] }>(join(root, "formation-inventory.json"));
  const reservations = json<{ reservations: { midcap: { status: string } } }>(join(root, "history.json"));
  if (reservations.data.reservations.midcap.status !== "sealed") throw new Error("Review historical reservations.");
  const calendar = (window: Window) => readProspectiveCalendar({
    schemaVersion: 1, timezone: "America/New_York", ...window, sources: rule.sources,
    closed: rule.closed.filter((date) => date >= window.from && date <= window.through),
    earlyCloses: rule.earlyCloses.filter((date) => date >= window.from && date <= window.through),
  });
  const censusRows = [];
  const formations = [];
  for (const { id, directory, formation, exit, previousPortfolioExitAt } of rule.formations) {
    const pilot = directory === "pilots/spy-2020q2";
    const location = join(root, directory);
    const reg = json<Registration>(join(location, "registration.json"));
    const early = typeof reg.data.roster === "string";
    const day = calendar(formation).session(formation.from);
    const entry = calendar(formation).nextSession(day.date);
    const terminal = calendar(exit);
    const forecastExitAt = terminal.anniversaryClose(day.date, rule.horizonYears).closeAt;
    const portfolioExitAt = terminal.anniversaryClose(entry.date, rule.horizonYears).closeAt;
    const oldExit = reg.data.portfolioExitAt ?? reg.data.fiveYearExecutionCloseAt!;
    if (Date.parse(reg.data.decisionAt ?? reg.data.formationAt!) !== Date.parse(day.closeAt) ||
        Date.parse(reg.data.scheduledEntryAt) !== Date.parse(entry.closeAt) ||
        Date.parse(reg.data.forecastExitAt ?? reg.data.fiveYearForecastCloseAt!) !== Date.parse(forecastExitAt) ||
        Date.parse(oldExit) !== Date.parse(previousPortfolioExitAt ?? portfolioExitAt) ||
        (previousPortfolioExitAt !== undefined && Date.parse(oldExit) === Date.parse(portfolioExitAt))) {
      throw new Error(`Unexpected exchange schedule or registration change for ${id}`);
    }
    const rosterRef = typeof reg.data.roster === "string"
      ? { path: reg.data.roster, sha256: reg.data.rosterSha256! }
      : reg.data.roster;
    const roster = json<Roster>(join(location, rosterRef.path), rosterRef.sha256);
    const holdings = roster.data.rows;
    const fund = reg.data.fund;
    const accession = fund?.holdingsAccession ?? roster.data.accession!;
    const publishedAt = fund?.holdingsAcceptedAt ?? roster.data.publishedAt!;
    const holdingsDate = fund?.holdingsDate ?? roster.data.holdingsDate!;
    if (holdings.length !== roster.data.originalHoldings ||
        (early ? holdingsDate >= day.date || !filingAvailableAt({ accession, publishedAt }, day)
          : holdingsDate !== day.date || roster.data.period !== holdingsDate ||
            roster.data.inputSha256 !== fund?.holdingsSha256)) {
      throw new Error(`Invalid whole-roster denominator or filing clock for ${id}`);
    }
    const freezePath = pilot ? "decision-v2/manifest.json" : "forecast-freeze-receipt.json";
    const freeze = json<Freeze>(join(location, freezePath));
    if ((freeze.data.registrationSha256 ?? freeze.data.registration?.sha256) !== reg.sha256 ||
        (!pilot && (freeze.data.rosterSha256 ?? freeze.data.roster?.sha256) !== roster.sha256)) {
      throw new Error(`The freeze does not match the registered roster for ${id}`);
    }
    const artifact = freeze.data.artifacts["decisions.jsonl"] ?? freeze.data.artifacts.decisions;
    const decisionSha = typeof artifact === "string" ? artifact : artifact.sha256;
    const raw = readFileSync(pilot ? join(location, "decision-v2/decisions.jsonl") : join(objects, decisionSha));
    if (sha(raw) !== decisionSha) throw new Error(`Changed decision rows for ${id}`);
    const decisions = raw.toString().trimEnd().split("\n").map((line) => JSON.parse(line) as Decision);
    const byHolding = new Map(decisions.map((row) => [early ? String(row.rosterRow) : row.securityId, row]));
    if (byHolding.size !== holdings.length || decisions.length !== holdings.length ||
        new Set(decisions.map((row) => row.securityId)).size !== holdings.length) {
      throw new Error(`Frozen decisions do not preserve each original holding for ${id}`);
    }

    const candidates = [];
    for (const holding of holdings) {
      const originalKey = early ? String(holding.row) : holding.securityId!;
      const decision = byHolding.get(originalKey);
      if (!decision || holding.name !== decision.name ||
          Date.parse(decision.decisionAt) !== Date.parse(day.closeAt) ||
          Date.parse(decision.scheduledEntryAt) !== Date.parse(entry.closeAt)) {
        throw new Error(`Cannot join original holding ${id} / ${originalKey} to its frozen decision`);
      }
      const candidateEquity = early ? holding.asset === "common-stock" : holding.disposition === "candidate-equity";
      const sourceSecurityId = holding.securityId ?? null;
      const row = { formation: id, holdingKey: decision.securityId, name: holding.name, candidateEquity,
        sourceSecurityId, cusip: holding.cusip ?? null, isin: holding.isin ?? null,
        datedTickerCandidate: decision.ticker ?? null, issuerCandidate: decision.issuerId ?? null };
      censusRows.push(JSON.stringify(row));
      if (candidateEquity) candidates.push({ row, decision });
    }
    const ranking = freeze.data.artifacts["portfolios.json"];
    if (pilot && (typeof ranking !== "string" || sha(readFileSync(join(location, "decision-v2/portfolios.json"))) !== ranking)) {
      throw new Error("The June 2020 intended portfolios have changed.");
    }
    formations.push({
      id, era: early ? "2014–2015" : "2020–2021", sizeBucket: rule.sizeBucket,
      holdingsFund: fund?.ticker ?? "IVV", benchmark: rule.benchmark, holdingsDate, accession, publishedAt,
      holdingsSource: fund?.holdingsSource ?? roster.data.source,
      holdingsSourceSha256: fund?.holdingsSha256 ?? roster.data.filingSha256,
      availability: early ? "prior-public-holdings" : "daily-transparent-archival-reconstitution",
      decisionAt: day.closeAt, scheduledEntryAt: entry.closeAt, forecastExitAt, portfolioExitAt,
      previousPortfolioExitAt: previousPortfolioExitAt ?? null,
      registrationSha256: reg.sha256, rosterSha256: roster.sha256, formationFreezeSha256: freeze.sha256,
      decisionRowsSha256: decisionSha, intendedWeightsSha256: pilot ? ranking : null,
      originalHoldings: holdings.length, equityCandidates: candidates.length,
      equityCandidatesWithSourceSecurityId: candidates.filter(({ row }) => row.sourceSecurityId !== null).length,
      equityCandidatesWithTickerLead: candidates.filter(({ row }) => row.datedTickerCandidate !== null).length,
      distinctIssuerLeads: new Set(candidates.flatMap(({ row }) => row.issuerCandidate ? [row.issuerCandidate] : [])).size,
      frozenDecisionPrices: candidates.filter(({ decision }) => (decision.decisionPrice ?? 0) > 0).length,
      frozenValuations: candidates.filter(({ decision }) => decision.forecast != null).length,
      evidence: pilot ? "bounded-shareholder-wealth-pilot" : "fundamental-development-freeze",
      outcomeIntake: pilot ? "existing-pilot-only" : early ? "await-scale-gate-and-reservation-overlap-review" : "await-scale-gate",
    });
  }
  if (JSON.stringify(formations.map(({ decisionAt }) => decisionAt.slice(0, 10))) !==
      JSON.stringify(inventory.data.verifiedFormations)) throw new Error("Scope differs from the eight registered formations.");
  const early = formations.filter(({ era }) => era === "2014–2015");
  const late = formations.filter(({ era }) => era === "2020–2021");
  if (early.length !== 4 || late.length !== 4 ||
      early.some(({ portfolioExitAt }) => portfolioExitAt >= late[0].decisionAt)) {
    throw new Error("Five-year development blocks overlap.");
  }
  const index = censusRows.join("\n") + "\n";
  return {
    index, receipt: {
      schemaVersion: 1, mode: "outcome-blind-market-scope-inventory", registrationSha256: rulesSha,
      formationInventorySha256: inventory.sha256, historyManifestSha256: reservations.sha256,
      indexSha256: sha(index), rows: censusRows.length, requiredDelivery: rule.requiredDelivery, formations,
    },
  };
}

if (process.argv.length < 3 || process.argv.length > 4) {
  throw new Error("Usage: node scripts/valuation-research-market-scope.ts <receipt.json> [local-holdings-index.jsonl]");
}
const { index, receipt } = census();
writeFileSync(process.argv[2], JSON.stringify(receipt, null, 2) + "\n");
if (process.argv[3]) writeFileSync(process.argv[3], index);
