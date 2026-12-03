import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { reconstructBenchmark, type BenchmarkInputs } from "./valuation-research-benchmark-track.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { rankAgreementBySize } from "./valuation-research-pilot-rank-agreement.ts";
import { scoreFrozenPilot } from "./valuation-research-outcomes.ts";
import { addThreeYearHoldingPaths, buildThreeYearReplay, readThreeYearReplay } from "./valuation-research-three-year-replay.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";
import { holdingWealth, pairedNetWealthComparison, pairedPositionWeights, summarizeSelectedWealth,
  type CorporateAction, type VerifiedQuote } from "./valuation-research-wealth.ts";

const [archive, mode, exportOption, coverageFile, ...extra] = process.argv.slice(2);
assert.ok(archive && !extra.length && (exportOption === undefined ||
  mode === "--include-cash-exits" && exportOption === "--export-coverage" && coverageFile) && (mode === undefined ||
  ["--include-continuing", "--include-continuing-chart", "--include-differential-cash", "--include-terminal-funds", "--include-cash-exits", "--three-year", "--three-year-holding-paths", "--three-year-dividend-gaps", "--rank-agreement", "--five-year-evidence-gaps"].includes(mode)),
  "Supply the private valuation archive path and an optional continuing-position evidence mode, --three-year, --three-year-holding-paths, --three-year-dividend-gaps, --rank-agreement, or --five-year-evidence-gaps. Use --include-cash-exits --export-coverage FILE to export dispositions.");
const root = "research/valuation";
const pilot = join(root, "pilots/spy-2020q2");
const get = (file: string) => {
  const bytes = readFileSync(file);
  return { data: JSON.parse(bytes.toString("utf8")), sha256: sha256(bytes) };
};
const ranking = get(join(root, "historical-ranking-2020q2-freeze.json"));
const formation = get(join(archive, "historical-ranking-2020q2/formation.json"));
assert.equal(formation.sha256, ranking.data.formationSha256);
const { policy, securities, portfolios, rankWeights } = formation.data;
const oldPolicy = get(join(pilot, "policy.json"));
const oldManifest = get(join(pilot, "decision-v2/manifest.json"));
const oldRegistration = get(join(pilot, "registration.json"));
assert.equal(oldManifest.data.policySha256, oldPolicy.sha256);
assert.equal(oldManifest.data.registrationSha256, oldRegistration.sha256);
for (const field of ["decisionAt", "scheduledEntryAt", "portfolioExitAt"]) {
  assert.equal(oldRegistration.data[field], policy[field]);
}
for (const field of ["entryBps", "exitBps", "reinvestmentBps"]) {
  assert.equal(policy.costsBySize.large[field], oldPolicy.data.wealth[field]);
}
assert.equal(policy.benchmark.bySize.large, "SPY");
const archiveReceipt = get(join(pilot, "alphabet-classes-wealth-receipt.json"));
assert.equal(archiveReceipt.data.decisionManifestSha256, oldManifest.sha256);
const rankAgreement = mode === "--rank-agreement";
const threeYear = rankAgreement || mode?.startsWith("--three-year")
  ? readThreeYearReplay(root, archive, formation.sha256, archiveReceipt.sha256) : null;
const { objectSha256, rawSha256 } = archiveReceipt.data.archives.evidence;
const object = readFileSync(join(archive, "snapshots/objects", objectSha256));
assert.equal(sha256(object), objectSha256);
const raw = gunzipSync(object);
assert.equal(sha256(raw), rawSha256);
type Score = ReturnType<typeof scoreFrozenPilot>;
const oldRows = new Map<string, { issuerId: string; ticker: string; decisionPrice: number }>();
const oldLedger = readFileSync(join(pilot, "decision-v2/decisions.jsonl"));
assert.equal(sha256(oldLedger), oldManifest.data.artifacts["decisions.jsonl"]);
for (const line of oldLedger.toString("utf8").trimEnd().split("\n")) {
  const data = JSON.parse(line);
  oldRows.set(data.securityId, data);
}
type Recovery = { source: string; lowerNetGrowth: number; upperNetGrowth: number };
const originalOutcome = JSON.parse(raw.toString("utf8")) as {
  exchangeSchedule: { from: string; through: string; sessions: ExchangeSession[] };
  rows: {
    securityId: string; ticker: string; documentedBounds?: Recovery;
    fromExecution?: { entry: VerifiedQuote | null; actions: CorporateAction[] };
  }[];
};
threeYear?.validateCalendar(originalOutcome.exchangeSchedule);
const evidenceById = new Map(originalOutcome.rows.map((row) => [row.securityId, row]));
const scratch = mkdtempSync(join(tmpdir(), "amber-historical-pilot-replay-"));
let score: Score;
try {
  const outcomes = join(scratch, "outcomes.json");
  writeFileSync(outcomes, raw, { flag: "wx" });
  score = scoreFrozenPilot(join(pilot, "decision-v2"), join(pilot, "registration.json"), join(pilot, "policy.json"), outcomes);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
const actual = new Map(score.rows.map((row) => [row.securityId, row]));
const large = securities.filter(({ size }: { size: string }) => size === "large") as {
  securityId: string; issuerId: string; ticker: string; decisionPrice: number;
}[];
const wealth = new Map<string, Score["rows"][number]["fromExecution"]>();
const bounded = new Map<string, { lower: number; upper: number }>();
for (const row of large) {
  const original = oldRows.get(row.securityId);
  const scored = actual.get(row.securityId);
  const evidence = evidenceById.get(row.securityId);
  assert.ok(original && scored && evidence, row.securityId);
  assert.equal(original.issuerId, row.issuerId);
  assert.equal(scored.issuerId, row.issuerId);
  assert.equal(original.ticker, row.ticker);
  assert.equal(evidence.ticker, row.ticker);
  assert.equal(original.decisionPrice, row.decisionPrice);
  wealth.set(row.securityId, scored.fromExecution);
  if (scored.fromExecution.status === "observed" && evidence.fromExecution?.entry) {
    threeYear?.add({ ...row, size: "large" }, evidence.fromExecution.entry, evidence.fromExecution.actions, policy.costsBySize.large);
  }
  const bounds = evidence.documentedBounds;
  if (scored.fromExecution.status === "unresolved" && bounds) {
    assert.ok(bounds.source && Number.isFinite(bounds.lowerNetGrowth) && Number.isFinite(bounds.upperNetGrowth) &&
      bounds.lowerNetGrowth >= 0 && bounds.upperNetGrowth >= bounds.lowerNetGrowth);
    bounded.set(row.securityId, { lower: bounds.lowerNetGrowth, upper: bounds.upperNetGrowth });
  }
}
const benchmarkReceipt = get(join(root, "historical-ranking-2020q2-benchmarks.json"));
const benchmark = benchmarkReceipt.data.benchmarks.find(({ ticker }: { ticker: string }) => ticker === "SPY").holdingPeriod;
assert.equal(benchmark.from, policy.scheduledEntryAt.slice(0, 10));
assert.equal(benchmark.through, policy.portfolioExitAt.slice(0, 10));
const years = (Date.parse(policy.portfolioExitAt) - Date.parse(policy.scheduledEntryAt)) / (86400000 * 365.2425);
const annual = (growth: number) => 100 * (growth ** (1 / years) - 1);

type ContinuingPosition = { securityId: string; issuerId: string; ticker: string; size: "mid" | "small";
  entryClose: number; exitClose: number };
type HoldingWindow = { first: string; last: string };
const frozen = new Map((securities as Pick<ContinuingPosition, "securityId" | "issuerId" | "ticker" | "size">[])
  .map((row) => [row.securityId, row]));

function addContinuingPosition(row: ContinuingPosition, { first, last }: HoldingWindow, actions: readonly CorporateAction[]) {
  assert.equal(first, policy.scheduledEntryAt.slice(0, 10));
  assert.equal(last, policy.portfolioExitAt.slice(0, 10));
  const target = frozen.get(row.securityId);
  assert.ok(target && !wealth.has(row.securityId));
  assert.ok(row.size === "mid" || row.size === "small");
  assert.equal(target.size, row.size);
  assert.equal(target.issuerId, row.issuerId);
  assert.equal(target.ticker, row.ticker);
  const market = "Public nominal close corroboration";
  const { entryBps, exitBps, reinvestmentBps } = policy.costsBySize[row.size];
  const result = holdingWealth({ securityId: row.securityId, scheduledEntry: first, scheduledExit: last, fillStatus: "filled",
    fill: { session: first, close: row.entryClose, source: market }, actions,
    endQuotes: new Map([[row.securityId, { session: last, close: row.exitClose, source: market }]]),
    costsBps: { entry: entryBps, exit: exitBps, reinvestment: reinvestmentBps } });
  assert.equal(result.status, "observed");
  wealth.set(row.securityId, result);
  threeYear?.add(target, { session: first, close: row.entryClose, source: market }, actions, policy.costsBySize[row.size]);
}

function addNoCashOutcomes(input: { data: { formationSha256: string; window: HoldingWindow; rows: (ContinuingPosition & {
  status: string; independentlyMatchedEntry: boolean; nominalEndpointMatch: boolean; bothCashInventoriesAgree: boolean;
  cashEventsInDolt: number; filingSource: string;
})[] } }) {
  assert.equal(input.data.formationSha256, formation.sha256);
  for (const row of input.data.rows) {
    if (row.status !== "corroborated-no-cash-continuation") continue;
    assert.ok(row.independentlyMatchedEntry && row.nominalEndpointMatch && row.bothCashInventoriesAgree && row.cashEventsInDolt === 0);
    assert.match(row.filingSource, /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\//);
    addContinuingPosition(row, input.data.window, []);
  }
}

function addContinuingOutcomes() {
  const receipt = get(join(root, "historical-ranking-2020q2-continuing-coverage.json"));
  const prior = get(join(archive, "historical-ranking-2020q2/continuing-position-evidence.json"));
  assert.equal(prior.sha256, receipt.data.sourceSha256.privatePositionEvidence);
  assert.equal(prior.data.registrationSha256, receipt.data.registrationSha256);
  assert.equal(receipt.data.formationSha256, formation.sha256);
  addNoCashOutcomes(prior);
  return receipt.sha256;
}

function addChartOutcomes() {
  const previous = get(join(root, "historical-ranking-2020q2-continuing-coverage.json"));
  const coverage = get(join(root, "historical-ranking-2020q2-chart-coverage.json"));
  const receipt = get(join(root, "historical-ranking-2020q2-chart-no-cash.json"));
  const input = get(join(archive, "historical-ranking-2020q2/chart-no-cash-evidence.json"));
  assert.equal(input.sha256, receipt.data.evidenceSha256);
  for (const field of ["formationSha256", "registrationSha256", "window", "sourceInventorySha256", "nasdaqCorroborationSha256"]) {
    assert.deepEqual(input.data[field], receipt.data[field]);
    assert.deepEqual(input.data[field], coverage.data[field]);
  }
  assert.equal(input.data.nasdaqCorroborationSha256, previous.data.sourceSha256.privatePositionEvidence);
  assert.equal(input.data.secNoCashFilingsSha256, previous.data.sourceSha256.secNoCashFilings);
  assert.equal(input.data.secNoCashFilingsSha256, receipt.data.secNoCashFilingsSha256);
  const bySize = { mid: 0, small: 0 };
  for (const row of input.data.rows) {
    assert.equal(row.status, "corroborated-no-cash-continuation");
    assert.ok(row.size === "mid" || row.size === "small");
    assert.match(row.chartSourceSha256, /^[a-f0-9]{64}$/);
    bySize[row.size as keyof typeof bySize]++;
  }
  assert.deepEqual(bySize, receipt.data.additionalBySize);
  addNoCashOutcomes(input);
  return receipt.sha256;
}

function addCashOutcomes() {
  const coverage = get(join(root, "historical-ranking-2020q2-chart-coverage.json"));
  const receipt = get(join(root, "historical-ranking-2020q2-differential-cash.json"));
  const input = get(join(archive, "historical-ranking-2020q2/differential-cash-evidence.json"));
  assert.equal(input.sha256, receipt.data.evidenceSha256);
  for (const field of ["formationSha256", "registrationSha256", "window"]) {
    assert.deepEqual(input.data[field], receipt.data[field]);
    assert.deepEqual(input.data[field], coverage.data[field]);
  }
  assert.equal(input.data.formationSha256, formation.sha256);
  assert.equal(input.data.chartSourceInventorySha256, coverage.data.sourceInventorySha256);
  assert.equal(input.data.chartSourceInventorySha256, receipt.data.chartSourceInventorySha256);
  const bySize: Record<string, number> = {};
  let dividendCount = 0;
  for (const row of input.data.rows as (ContinuingPosition & { chartSourceSha256: string; dividends: {
    date: string; amount: number; nominalClose: number; issuerEvidence: { source?: string; accession?: string };
  }[] })[]) {
    assert.match(row.chartSourceSha256, /^[a-f0-9]{64}$/);
    assert.ok(row.dividends.length);
    const actions = row.dividends.map(({ date, amount, nominalClose, issuerEvidence }): CorporateAction => {
      assert.ok(input.data.window.first < date && date <= input.data.window.last && amount > 0);
      const source = issuerEvidence.source ?? (issuerEvidence.accession &&
        `https://www.sec.gov/Archives/edgar/data/${Number(row.issuerId)}/${issuerEvidence.accession.replaceAll("-", "")}/`);
      assert.ok(typeof source === "string" && source.startsWith("https://"));
      return { type: "dividend", securityId: row.securityId, session: date, amount, source,
        reinvestAt: { session: date, close: nominalClose, source: "Public nominal close corroboration" } };
    });
    addContinuingPosition(row, input.data.window, actions);
    bySize[row.size] = (bySize[row.size] ?? 0) + 1;
    dividendCount += actions.length;
  }
  assert.equal(dividendCount, receipt.data.dividendsVerified);
  assert.deepEqual(bySize, receipt.data.matchedPayoffsBySize);
  return receipt.sha256;
}

function addTerminalFundOutcomes() {
  const receipt = get(join(root, "historical-ranking-2020q2-fund-identity.json"));
  const input = get(join(archive, "historical-ranking-2020q2/terminal-fund-payoffs.json"));
  assert.equal(input.sha256, receipt.data.terminalPayoffEvidenceSha256);
  assert.equal(input.data.formationSha256, receipt.data.formationSha256);
  assert.equal(input.data.registrationSha256, receipt.data.registrationSha256);
  assert.equal(input.data.window.terminalMark, receipt.data.terminalDate);
  assert.equal(input.data.sourceInventorySha256, receipt.data.terminalPriceScreen.sourceInventorySha256);
  assert.equal(input.data.rows.length, receipt.data.terminalPriceScreen.results.verifiedNoCashPayoffs);
  for (const row of input.data.rows) {
    assert.equal(row.status, "corroborated-no-cash-continuation");
    assert.equal(receipt.data.additionalTerminalMatches[row.securityId]?.ticker, row.ticker);
    assert.match(row.chartSourceSha256, /^[a-f0-9]{64}$/);
  }
  addNoCashOutcomes(input);
  return receipt.sha256;
}

function addCashExitBounds() {
  const evidence = get(join(root, "historical-ranking-2020q2-cash-exit-evidence.json"));
  const entries = get(join(root, "historical-ranking-2020q2-exit-entries.json"));
  assert.equal(evidence.data.formationSha256, formation.sha256);
  assert.equal(entries.data.formationSha256, formation.sha256);
  assert.equal(evidence.data.entryReceiptSha256, entries.sha256);
  assert.equal(entries.data.entrySession, benchmark.from);
  const folder = join(archive, "prospective-benchmark-long-rehearsal");
  const calendarPin = get(join(folder, "calendar.json"));
  assert.equal(calendarPin.sha256, benchmarkReceipt.data.calendarSha256);
  const calendar = readProspectiveCalendar(calendarPin.data);
  const sessions = calendar.sessionsBetween(benchmarkReceipt.data.from, benchmarkReceipt.data.through);
  const benchmarkSources = new Map((benchmarkReceipt.data.sources as { name: string; sha256: string }[]).map((pin) => {
    assert.match(pin.name, /^[\w.-]+$/);
    const bytes = readFileSync(join(folder, pin.name));
    assert.equal(sha256(bytes), pin.sha256, pin.name);
    return [pin.name, { sha256: pin.sha256, bytes }] as const;
  }));
  const originals = new Set([...benchmarkSources].filter(([name]) => !name.endsWith("-benchmark-inputs.json"))
    .map(([, pin]) => pin.sha256));
  type Terms = { ticker: string; lastTrade: string; cashPerShare: string; reviewedHoldingPath?: { effective: string } };
  const tracks = new Map<string, ReturnType<typeof reconstructBenchmark>["track"]>();
  const intervals = Object.fromEntries(Object.entries(evidence.data.fixedCashExitTerms as Record<string, Terms>)
    .flatMap(([security, { ticker, lastTrade, cashPerShare, reviewedHoldingPath }]) => {
      if (!reviewedHoldingPath) return [];
      const row = frozen.get(security);
      const entry = entries.data.positions[security];
      assert.ok(row && row.ticker === ticker && entry.ticker === ticker && entry.size === row.size);
      assert.equal(entry.entry.status, "exact-match");
      assert.equal(entry.decision.status, "exact-match");
      assert.ok(!wealth.has(security) && !bounded.has(security), ticker);
      const { effective } = reviewedHoldingPath;
      assert.ok(benchmark.from < lastTrade && lastTrade < effective && effective < benchmark.through, ticker);
      calendar.session(effective);
      const id = policy.benchmark.bySize[row.size] as string;
      let track = tracks.get(id);
      if (!track) {
        const pin = benchmarkSources.get(id + "-benchmark-inputs.json");
        const reference = benchmarkReceipt.data.benchmarks.find(({ ticker }: { ticker: string }) => ticker === id);
        assert.ok(pin && reference);
        assert.equal(pin.sha256, reference.benchmarkInputsSha256);
        track = reconstructBenchmark(JSON.parse(pin.bytes.toString("utf8")) as BenchmarkInputs, sessions, originals).track;
        assert.equal(track.id, id);
        assert.ok(Math.abs(track.levels.at(-1)!.close - reference.reconstructedGrossGrowth) < 1e-12, id);
        tracks.set(id, track);
      }
      const start = track.levels.find(({ session }) => session === benchmark.from);
      const end = track.levels.find(({ session }) => session === benchmark.through);
      assert.ok(start && end);
      const reference = benchmarkReceipt.data.benchmarks.find(({ ticker }: { ticker: string }) => ticker === id);
      assert.ok(Math.abs(end.close / start.close - reference.holdingPeriod.grossGrowth) < 1e-12, id);
      const { entryBps, exitBps, reinvestmentBps } = policy.costsBySize[row.size];
      const entryClose = Number(entry.entry.close);
      const cash = Number(cashPerShare);
      assert.ok(Number.isFinite(entryClose) && entryClose > 0 && Number.isFinite(cash) && cash > 0, ticker);
      const candidateCloses = track.levels.filter(({ session }) => effective < session && session <= benchmark.through);
      assert.ok(candidateCloses.length);
      const cashFactor = Math.max(1, ...candidateCloses.map(({ close }) =>
        end.close / close * (1 - exitBps / 10_000) / (1 + reinvestmentBps / 10_000)));
      const interval = { lower: 0, upper: cash / (entryClose * (1 + entryBps / 10_000)) * cashFactor };
      bounded.set(security, interval);
      return [[security, { ticker, effective, entryClose, cashPerShare: cash, benchmark: id, ...interval }] as const];
    }));
  return { evidenceSha256: evidence.sha256, intervals };
}

const continuingReceipt = mode ? addContinuingOutcomes() : null;
const chartReceipt = mode && mode !== "--include-continuing" ? addChartOutcomes() : null;
const fiveYearEvidenceGaps = mode === "--five-year-evidence-gaps";
const includeCashExits = mode === "--include-cash-exits" || rankAgreement || fiveYearEvidenceGaps;
const includeTerminalFunds = includeCashExits || mode === "--include-terminal-funds" || threeYear !== null;
const differentialCashReceipt = includeTerminalFunds || mode === "--include-differential-cash" ? addCashOutcomes() : null;
const terminalFundReceipt = includeTerminalFunds ? addTerminalFundOutcomes() : null;
const cashExitBounds = includeCashExits ? addCashExitBounds() : null;
const payoff = (securityId: string) => {
  const row = wealth.get(securityId);
  return row && row.status !== "unresolved" ? { net: row.net } : { net: null, bounds: bounded.get(securityId) };
};
type Orders = { intended: { securityId: string; weight: number }[] };
const largeGroup = (name: string) => /^(neutral-)?large-/.test(name);
const orders = new Map<string, Orders["intended"]>();
for (const [name, value] of Object.entries(portfolios as Record<string, Orders>)) {
  if (continuingReceipt || largeGroup(name)) orders.set(name, value.intended);
}
for (const [name, value] of Object.entries(rankWeights as Record<string, Orders>)) {
  if (continuingReceipt || largeGroup(name)) orders.set(name + "-rank-weighted", value.intended);
}
const results = Object.fromEntries([...orders].map(([name, intended]) => {
  const summary = summarizeSelectedWealth(intended, wealth);
  const byPosition = intended.map(({ securityId, weight }) => {
    const row = payoff(securityId);
    return { weight, lower: row.net ?? row.bounds?.lower, upper: row.net ?? row.bounds?.upper, net: row.net };
  });
  const allBounded = byPosition.every(({ lower }) => lower !== undefined);
  const netBounds = allBounded ? {
    lower: byPosition.reduce((sum, item) => sum + item.weight * item.lower!, 0),
    upper: byPosition.reduce((sum, item) => sum + item.weight * item.upper!, 0),
  } : null;
  const exact = byPosition.flatMap((row) => row.net !== null ? [row.net] : []).sort((a, b) => a - b);
  const halfway = Math.floor(exact.length / 2);
  const medianStockNet = exact.length !== byPosition.length ? null :
    exact.length % 2 ? exact[halfway] : (exact[halfway - 1] + exact[halfway]) / 2;
  const winner = byPosition.reduce((best, row) => (row.net ?? 0) > (best.net ?? 0) ? row : best);
  return [name, { positions: intended.length, ...summary,
    boundedPositions: intended.filter(({ securityId }) => bounded.has(securityId)).length, netBounds,
    netAnnualizedPct: summary.net === null ? null : annual(summary.net),
    annualizedNetBoundsPct: netBounds ? { lower: annual(netBounds.lower), upper: annual(netBounds.upper) } : null,
    medianStockNet, netExcludingHighestReturn: summary.net === null ? null : (summary.net - winner.weight * winner.net!) / (1 - winner.weight) }];
}));
const comparisonPairs: { name: string; size: string; candidate: Orders["intended"]; reference: Orders["intended"] }[] = [];
const groupNames = continuingReceipt ? ["large", "mid", "small", "combined"] : ["large"];
for (const size of groupNames) {
  for (const prefix of [size + "-", "neutral-" + size + "-"]) {
    for (const suffix of ["", "-rank-weighted"]) {
      const candidate = prefix + "normalized-cash-yield" + suffix;
      for (const strategy of ["fair-value-gap", "shareholder-irr", "eligible-equal-weight"]) {
        const reference = strategy === "eligible-equal-weight" ? size + "-" + strategy : prefix + strategy + suffix;
        comparisonPairs.push({ name: candidate + "-versus-" + reference, size,
          candidate: orders.get(candidate)!, reference: orders.get(reference)! });
      }
    }
  }
}
const comparisons = Object.fromEntries(comparisonPairs.map(({ name, candidate, reference }) =>
  [name, pairedNetWealthComparison(candidate, reference, payoff)]));
const observedBySize = continuingReceipt ? Object.fromEntries(["large", "mid", "small"].map((size) => {
  const eligible = securities.filter((row: { size: string }) => row.size === size);
  return [size, { eligible: eligible.length, observed: eligible.filter((row: { securityId: string }) => wealth.get(row.securityId)?.status === "observed").length,
    bounded: eligible.filter((row: { securityId: string }) => bounded.has(row.securityId)).length }];
})) : undefined;
const report = { schemaVersion: 1, scope: continuingReceipt ? "partial-development-replay-across-size-bands" : "same-window-large-cap-development-replay",
  formationSha256: formation.sha256, oldDecisionManifestSha256: oldManifest.sha256, oldPayoffEvidenceSha256: rawSha256,
  oldPayoffReceiptSha256: archiveReceipt.sha256, benchmarkReceiptSha256: benchmarkReceipt.sha256, holdingPeriod: benchmark,
  benchmark: { ticker: "SPY", annualizedGrossPct: annual(benchmark.grossGrowth),
    previousCashReinvestmentBenchmarkGrossGrowth: score.strategies["eligible-equal-weight"].benchmarkGrowth },
  ...(continuingReceipt ? { continuingReceiptSha256: continuingReceipt, observedBySize } : {}),
  ...(chartReceipt ? { chartReceiptSha256: chartReceipt } : {}),
  ...(differentialCashReceipt ? { differentialCashReceiptSha256: differentialCashReceipt } : {}),
  ...(terminalFundReceipt ? { terminalFundIdentityReceiptSha256: terminalFundReceipt } : {}),
  eligibleIssuers: continuingReceipt ? securities.length : large.length, observed: [...wealth.values()].filter(({ status }) => status === "observed").length,
  bounded: bounded.size, results, comparisons };

if (threeYear) {
  assert.equal(threeYear.entry, policy.scheduledEntryAt.slice(0, 10));
  assert.equal(report.observed, threeYear.priorObserved);
  const baseline = buildThreeYearReplay(threeYear, securities, orders);
  if (mode === "--three-year") {
    console.log(JSON.stringify(baseline, null, 2));
  } else {
    const holdingPathSupplement = addThreeYearHoldingPaths(root, archive, threeYear, frozen, policy.costsBySize, baseline);
    const expanded = { ...buildThreeYearReplay(threeYear, securities, orders), holdingPathSupplement };
    if (mode === "--three-year-dividend-gaps" || rankAgreement) {
      const dividendGapSupplement = addThreeYearHoldingPaths(root, archive, threeYear, frozen, policy.costsBySize, expanded, "dividend-gap");
      const replay = { ...buildThreeYearReplay(threeYear, securities, orders), holdingPathSupplement, dividendGapSupplement };
      if (rankAgreement) {
        const registration = get(join(root, "historical-ranking-2020q2-size-rank-agreement-registration.json"));
        const expectedThree = get(join(root, "historical-ranking-2020q2-three-year-dividend-gap-replay.json"));
        const expectedFive = get(join(root, "historical-ranking-2020q2-cash-exit-replay.json"));
        assert.deepEqual(registration.data.sourceSha256, {
          "historical-ranking-2020q2-freeze.json": ranking.sha256,
          "historical-ranking-2020q2-three-year-dividend-gap-replay.json": expectedThree.sha256,
          "historical-ranking-2020q2-cash-exit-replay.json": expectedFive.sha256,
        });
        assert.deepEqual(replay, expectedThree.data);
        assert.deepEqual(observedBySize, expectedFive.data.observedBySize);
        assert.deepEqual(cashExitBounds, expectedFive.data.cashExitBounds);
        const results = {
          threeYear: { exit: threeYear.executionExit, groups: rankAgreementBySize(securities, (id) => ({
            net: threeYear.wealth.get(id)?.net ?? null,
          })) },
          fiveYear: { exit: { date: benchmark.through, closeAt: policy.portfolioExitAt },
            groups: rankAgreementBySize(securities, (id) => {
              const outcome = wealth.get(id);
              return { net: outcome?.status === "observed" ? outcome.net : null, bounds: bounded.get(id) };
            }) },
        };
        console.log(JSON.stringify({ schemaVersion: 1, scope: registration.data.scope, registrationSha256: registration.sha256,
          formationSha256: formation.sha256, sources: registration.data.sourceSha256, entry: policy.scheduledEntryAt,
          results }, null, 2));
      } else {
        console.log(JSON.stringify(replay, null, 2));
      }
    } else {
      console.log(JSON.stringify(expanded, null, 2));
    }
  }
} else if (cashExitBounds) {
  const prior = get(join(root, "historical-ranking-2020q2-terminal-fund-replay.json"));
  assert.equal(report.formationSha256, prior.data.formationSha256);
  assert.equal(report.benchmarkReceiptSha256, prior.data.benchmarkReceiptSha256);
  assert.equal(report.observed, prior.data.observed);
  assert.equal(report.bounded - prior.data.bounded, Object.keys(cashExitBounds.intervals).length);
  const affectedPortfolios = Object.fromEntries([...orders.entries()].flatMap(([name, weights]) => {
    const attached = weights.filter(({ securityId }) => Object.hasOwn(cashExitBounds.intervals, securityId));
    if (!attached.length) return [];
    return [[name, { newlyBoundedPositions: attached.length, newlyBoundedWeight: attached.reduce((sum, row) => sum + row.weight, 0),
      netBounds: results[name].netBounds }]];
  }));
  const summarize = (row: NonNullable<ReturnType<typeof pairedNetWealthComparison>>) => ({
    lower: row.lower, upper: row.upper, unboundedCandidateWeight: row.unboundedCandidateWeight,
    unboundedReferenceWeight: row.unboundedReferenceWeight,
  });
  const affectedComparisons = Object.fromEntries(Object.entries(comparisons)
    .flatMap(([name, current]) => {
      const original = prior.data.comparisons[name];
      if (!original || !current || JSON.stringify(current) === JSON.stringify(original)) return [];
      return [[name, { before: summarize(original), after: summarize(current) }]];
    }));
  const cashExitReplay = { schemaVersion: 1, scope: report.scope, formationSha256: report.formationSha256,
    priorReplaySha256: prior.sha256, benchmarkReceiptSha256: report.benchmarkReceiptSha256,
    observedBySize, observed: report.observed, bounded: report.bounded, cashExitBounds, affectedPortfolios, affectedComparisons };
  if (fiveYearEvidenceGaps) {
    const verified = get(join(root, "historical-ranking-2020q2-cash-exit-replay.json"));
    assert.deepEqual(cashExitReplay, verified.data);
    const gaps = comparisonPairs.map(({ name, size, candidate, reference }) => {
      const result = comparisons[name];
      assert.ok(result);
      const lower = { ids: new Set<string>(), weight: 0 };
      const upper = { ids: new Set<string>(), weight: 0 };
      for (const { securityId, difference } of pairedPositionWeights(candidate, reference)) {
        const outcome = payoff(securityId);
        if (difference === 0 || outcome.net !== null || outcome.bounds) continue;
        const endpoint = difference < 0 ? lower : upper;
        endpoint.ids.add(securityId);
        endpoint.weight += Math.abs(difference);
      }
      assert.equal(lower.weight, result.unboundedReferenceWeight);
      assert.equal(upper.weight, result.unboundedCandidateWeight);
      assert.equal(lower.ids.size > 0, result.lower === null);
      assert.equal(upper.ids.size > 0, result.upper === null);
      return { name, size, direction: result.missingWealthSensitivity.direction, lower, upper };
    });
    const countDistinct = (rows: typeof gaps) => new Set(rows.flatMap(({ lower, upper }) => [...lower.ids, ...upper.ids])).size;
    const summaries = Object.fromEntries(groupNames.map((size) => {
      const rows = gaps.filter((row) => row.size === size);
      return [size, { comparisons: rows.length, inconclusiveComparisons: rows.filter((row) => row.direction === "inconclusive").length,
        anyFiniteEndpoint: rows.filter(({ lower, upper }) => lower.ids.size === 0 || upper.ids.size === 0).length,
        bothEndpointsFinite: rows.filter(({ lower, upper }) => lower.ids.size === 0 && upper.ids.size === 0).length,
        fewestMissingPayoffBoundsForOneFiniteEndpoint: Math.min(...rows.map(({ lower, upper }) => Math.min(lower.ids.size, upper.ids.size))),
        distinctMissingPayoffBoundsForBothEndpointsAcrossComparisons: countDistinct(rows) }];
    }));
    console.log(JSON.stringify({ schemaVersion: 1, scope: "five-year development evidence gaps across frozen portfolio comparisons",
      formationSha256: formation.sha256, cashExitReplaySha256: verified.sha256, entry: policy.scheduledEntryAt, exit: policy.portfolioExitAt,
      distinctMissingPayoffBoundsAcrossAllComparisons: countDistinct(gaps), summaries,
      comparisons: gaps.map(({ name, direction, lower, upper }) => ({ name, direction,
        lower: { missingPayoffBounds: lower.ids.size, weight: lower.weight },
        upper: { missingPayoffBounds: upper.ids.size, weight: upper.weight } })) }, null, 2));
  } else {
    console.log(JSON.stringify(cashExitReplay, null, 2));
  }
  if (coverageFile) writeFileSync(coverageFile, JSON.stringify({ formationSha256: formation.sha256, holdingPeriod: { first: benchmark.from, last: benchmark.through },
    positions: [...frozen.values()].map(({ securityId, issuerId, size }) => ({ securityId, issuerId, size,
      status: wealth.get(securityId)?.status === "observed" ? "observed" : bounded.has(securityId) ? "bounded" : "unbounded" })) }, null, 2) + "\n",
  { flag: "wx" });
} else {
  console.log(JSON.stringify(report, null, 2));
}
