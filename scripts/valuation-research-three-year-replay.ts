import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { ResearchCalendar, type ExchangeSession } from "./valuation-research-time.ts";
import { holdingWealth, pairedNetWealthComparison, summarizeSelectedWealth,
  type CorporateAction, type VerifiedQuote } from "./valuation-research-wealth.ts";

const study = "historical-ranking-2020q2";
const sizes = ["large", "mid", "small"] as const;
type Size = typeof sizes[number];
type Security = { securityId: string; issuerId: string; ticker: string; size?: Size };
type Order = { securityId: string; weight: number };
type Wealth = ReturnType<typeof holdingWealth>;
type Clock = { date: string; closeAt: string };
type Costs = { entryBps: number; exitBps: number; reinvestmentBps: number };
type BenchmarkHorizon = { years: number; forecastExit: string; executionExit: string; executionAnnualizedPct: number };

function checkedJson<T>(path: string, expected?: string) {
  const bytes = readFileSync(path);
  const digest = sha256(bytes);
  if (expected) assert.equal(digest, expected, path);
  return { data: JSON.parse(bytes.toString("utf8")) as T, sha256: digest };
}

export function readThreeYearReplay(root: string, archive: string, formationSha256: string, payoffReceiptSha256: string) {
  const registration = checkedJson<{ formationSha256: string; quoteReceiptSha256: string; largeCapPayoffReceiptSha256: string;
    fullHorizonPayoffReceiptSha256: string; benchmarkAuditSha256: string }>(join(root, study + "-three-year-replay-registration.json"));
  assert.equal(registration.data.formationSha256, formationSha256);
  assert.equal(registration.data.largeCapPayoffReceiptSha256, payoffReceiptSha256);
  const prior = checkedJson<{ formationSha256: string; observed: number }>(join(root, study + "-cash-exit-replay.json"),
    registration.data.fullHorizonPayoffReceiptSha256);
  assert.equal(prior.data.formationSha256, formationSha256);
  const receipt = checkedJson<{ formationSha256: string; clocks: { forecastExit: Clock; executionExit: Clock };
    quoteInputsCount: number; quoteInputsSha256: string }>(join(root, study + "-three-year-quotes-receipt.json"), registration.data.quoteReceiptSha256);
  assert.equal(receipt.data.formationSha256, formationSha256);
  const quotes = checkedJson<Record<string, { issuerId: string; ticker: string; size: Size; closes: Record<string, string> }>>(
    join(archive, "spy-2020q2-three-year-screen/quote-inputs.json"), receipt.data.quoteInputsSha256).data;
  assert.equal(Object.keys(quotes).length, receipt.data.quoteInputsCount);
  const benchmark = checkedJson<{ decision: string; execution: string; benchmarks: { id: string; horizons: BenchmarkHorizon[] }[] }>(
    join(root, "pilots/spy-2020q2/benchmark-source-audit.json"), registration.data.benchmarkAuditSha256);
  const { forecastExit, executionExit } = receipt.data.clocks;
  const entry = benchmark.data.execution;
  const exit = executionExit.date;
  const benchmarks = Object.fromEntries(benchmark.data.benchmarks.map(({ id, horizons }) => {
    const threeYear = horizons.find(({ years }) => years === 3);
    assert.ok(threeYear);
    assert.equal(threeYear.forecastExit, forecastExit.date);
    assert.equal(threeYear.executionExit, exit);
    return [id, threeYear.executionAnnualizedPct];
  }));
  const wealth = new Map<string, Wealth>();

  return { entry, executionExit, wealth, formationSha256, benchmarks, registrationSha256: registration.sha256,
    quoteReceiptSha256: receipt.sha256, fullHorizonPayoffReceiptSha256: prior.sha256, priorObserved: prior.data.observed,
    validateCalendar(schedule: { from: string; through: string; sessions: ExchangeSession[] }) {
      const calendar = new ResearchCalendar(schedule.sessions, schedule.from, schedule.through);
      for (const [start, end] of [[benchmark.data.decision, forecastExit], [entry, executionExit]] as const) {
        const observed = calendar.anniversaryClose(start, 3);
        assert.equal(observed.date, end.date);
        assert.equal(Date.parse(observed.closeAt), Date.parse(end.closeAt));
      }
    },
    add(row: Security, fill: VerifiedQuote, actions: readonly CorporateAction[], costs: Costs) {
      const mark = quotes[row.securityId];
      if (!mark) return;
      assert.equal(fill.session, entry);
      assert.equal(mark.issuerId, row.issuerId);
      assert.equal(mark.ticker, row.ticker);
      assert.equal(mark.size, row.size);
      assert.ok(!wealth.has(row.securityId));
      const throughExit = actions.filter(({ session }) => session > entry && session <= exit);
      if (throughExit.some((action) => action.securityId !== row.securityId ||
        action.type === "distribution" || action.type === "exit")) return;
      const result = holdingWealth({ securityId: row.securityId, scheduledEntry: entry, scheduledExit: exit, fillStatus: "filled",
        fill, actions: throughExit, endQuotes: new Map([[row.securityId, { session: exit, close: Number(mark.closes[exit]),
          source: "Dated fund class and corroborated public close" }]]),
        costsBps: { entry: costs.entryBps, exit: costs.exitBps, reinvestment: costs.reinvestmentBps } });
      assert.equal(result.status, "observed");
      wealth.set(row.securityId, result);
    },
  };
}

export function buildThreeYearReplay(replay: ReturnType<typeof readThreeYearReplay>, securities: readonly Security[],
  orders: ReadonlyMap<string, Order[]>) {
  const { entry, executionExit, wealth, formationSha256, benchmarks, registrationSha256, quoteReceiptSha256,
    fullHorizonPayoffReceiptSha256 } = replay;
  const observedBySize = Object.fromEntries(sizes.map((size) => {
    const eligible = securities.filter((row) => row.size === size);
    return [size, { eligible: eligible.length, observed: eligible.filter(({ securityId }) => wealth.has(securityId)).length }];
  }));
  const results = Object.fromEntries([...orders].map(([name, intended]) => {
    const { observedWeight, unresolvedWeight } = summarizeSelectedWealth(intended, wealth);
    return [name, { positions: intended.length, observedWeight, unresolvedWeight }];
  }));
  const comparisons = {};
  for (const prefix of [...sizes, "combined"].flatMap((group) => [group, "neutral-" + group])) {
    const candidate = prefix + "-normalized-cash-yield";
    const candidateOrders = orders.get(candidate);
    assert.ok(candidateOrders);
    for (const strategy of ["fair-value-gap", "shareholder-irr"]) {
      const reference = prefix + "-" + strategy;
      const referenceOrders = orders.get(reference);
      assert.ok(referenceOrders);
      const result = pairedNetWealthComparison(candidateOrders, referenceOrders, (id) => ({ net: wealth.get(id)?.net ?? null }));
      assert.ok(result);
      const { lower, upper, unboundedCandidateWeight, unboundedReferenceWeight, missingWealthSensitivity } = result;
      Object.assign(comparisons, { [candidate + "-versus-" + reference]: {
        lower, upper, unboundedCandidateWeight, unboundedReferenceWeight, direction: missingWealthSensitivity.direction,
      } });
    }
  }
  return { schemaVersion: 1, scope: "partial-three-year-execution-sensitivity", formationSha256, registrationSha256,
    quoteReceiptSha256, fullHorizonPayoffReceiptSha256, holdingPeriod: { entry, exit: executionExit },
    benchmarkAnnualizedGrossPct: benchmarks, observedBySize, results, comparisons };
}

type HoldingPath = { securityId: string; ticker: string; issuerId: string; size: "mid" | "small"; entryClose: number;
  dividends: { date: string; amount: number; close: number; accession: string; nasdaqDateMissing?: boolean;
    issuerPeriod?: { accession: string; tag: string; start: string; end: string; filed: string } }[];
  issuerNoCashSource: string | null; chartSha256: string; nasdaqCashSha256: string };

export function addThreeYearHoldingPaths(root: string, archive: string, replay: ReturnType<typeof readThreeYearReplay>,
  frozen: ReadonlyMap<string, Security>, costsBySize: Record<Size, Costs>, baseline: ReturnType<typeof buildThreeYearReplay>,
  supplement: "holding-path" | "dividend-gap" = "holding-path") {
  const name = study + "-three-year-" + supplement;
  const registration = checkedJson<{ sourceSha256: Record<string, string> }>(join(root, name + "-registration.json"));
  const gap = supplement === "dividend-gap";
  const priorName = study + (gap ? "-three-year-expanded-replay.json" : "-three-year-replay.json");
  const priorSha256 = registration.data.sourceSha256[priorName];
  assert.match(priorSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(checkedJson(join(root, priorName), priorSha256).data, baseline);
  const receipt = checkedJson<{ registrationSha256: string; formationSha256: string; pathsSha256: string;
    paths: number; entry: string; exit: string }>(join(root, name + "-receipt.json"));
  assert.equal(receipt.data.registrationSha256, registration.sha256);
  assert.equal(receipt.data.formationSha256, replay.formationSha256);
  const evidence = checkedJson<{ registrationSha256: string; formationSha256: string; paths: HoldingPath[];
    entry: string; exit: string }>(join(archive, "spy-2020q2-three-year-screen", gap ? "three-year-dividend-gap-paths.json" : "three-year-holding-paths.json"),
    receipt.data.pathsSha256);
  assert.equal(evidence.data.registrationSha256, registration.sha256);
  assert.equal(evidence.data.formationSha256, replay.formationSha256);
  assert.equal(evidence.data.paths.length, receipt.data.paths);
  assert.equal(new Set(evidence.data.paths.map(({ securityId }) => securityId)).size, receipt.data.paths);
  assert.equal(evidence.data.entry, replay.entry);
  assert.equal(evidence.data.exit, replay.executionExit.date);
  assert.equal(receipt.data.entry, evidence.data.entry);
  assert.equal(receipt.data.exit, evidence.data.exit);
  const newlyObserved = { mid: 0, small: 0 };
  let reused = 0;
  for (const path of evidence.data.paths) {
    const row = frozen.get(path.securityId);
    assert.ok(row && (path.size === "mid" || path.size === "small"));
    assert.equal(row.issuerId, path.issuerId);
    assert.equal(row.ticker, path.ticker);
    assert.equal(row.size, path.size);
    assert.match(path.chartSha256, /^[a-f0-9]{64}$/);
    assert.match(path.nasdaqCashSha256, /^[a-f0-9]{64}$/);
    if (replay.wealth.has(path.securityId)) {
      reused++;
      continue;
    }
    if (gap) assert.ok(path.dividends.some(({ nasdaqDateMissing }) => nasdaqDateMissing === true));
    if (path.dividends.length === 0) assert.match(path.issuerNoCashSource ?? "", /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\//);
    const actions = path.dividends.map(({ date, amount, close, accession, issuerPeriod }): CorporateAction => {
      assert.match(accession, /^\d{10}-\d{2}-\d{6}$/);
      assert.ok(replay.entry < date && date <= replay.executionExit.date && amount > 0 && close > 0);
      if (gap) {
        assert.ok(issuerPeriod && ["CommonStockDividendsPerShareCashPaid", "CommonStockDividendsPerShareDeclared"].includes(issuerPeriod.tag));
        assert.equal(issuerPeriod.accession, accession);
        assert.ok(replay.entry <= issuerPeriod.start && issuerPeriod.start <= date && date <= issuerPeriod.end &&
          issuerPeriod.end <= replay.executionExit.date && issuerPeriod.end <= issuerPeriod.filed);
      }
      return { type: "dividend", session: date, securityId: path.securityId, amount,
        source: `https://www.sec.gov/Archives/edgar/data/${Number(path.issuerId)}/${accession.replaceAll("-", "")}/`,
        reinvestAt: { session: date, close, source: "Corroborated public nominal close" } };
    });
    replay.add(row, { session: replay.entry, close: path.entryClose, source: "Corroborated public nominal close" }, actions, costsBySize[path.size]);
    assert.equal(replay.wealth.get(path.securityId)?.status, "observed");
    newlyObserved[path.size]++;
  }
  return { registrationSha256: registration.sha256, receiptSha256: receipt.sha256, baselineReplaySha256: priorSha256,
    verifiedPaths: receipt.data.paths, alreadyObserved: reused, newlyObserved };
}
