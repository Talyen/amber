import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkpointSessions, reviewMaturedCohorts, scoreProspectiveCheckpoint,
  type CheckpointEvidence } from "../scripts/valuation-research-checkpoint.ts";
import type { BenchmarkInputs } from "../scripts/valuation-research-benchmark-track.ts";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import type { Evaluation, ForecastRow } from "../scripts/valuation-research-prospective.ts";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";

for (const horizon of [3, 5, 7] as const) test(`prospective year-${horizon} wealth scores both clocks and retains original market files`, (t) => {
  const close = (date: string) => ({ date, closeAt: date + "T21:00:00Z" });
  const decision = close("2026-12-31");
  const entry = close("2027-01-04");
  const distributed = "2028-06-30";
  const forecastEnd = `${2026 + horizon}-12-31`;
  const portfolioEnd = `${2027 + horizon}-01-04`;
  const calendar = new ResearchCalendar([decision, entry, close(distributed), close(forecastEnd), close(portfolioEnd)],
    decision.date, portfolioEnd);
  const quarter = { id: "2026q4", decision, entry };
  const quote = (session: string, value: number) => ({ session, close: value, source: "Synthetic verified market receipt" });
  const evaluation: Evaluation = {
    route: "operating", lens: "fcf", earningsFallback: false, assumptions: null, fairValue: 120, fairValueUpsidePct: 20,
    irrPct: 20, shareholderIrrPct: 10, rankShareholderIrrPct: 10,
    publishedReturnField: "irrPct", publishedReturnBasis: "Enterprise IRR", annualForecasts: null, withholding: null,
  };
  const forecasts: ForecastRow[] = ["parent", "unfilled", "cash"].map((securityId, index) => ({
    securityId, issuerId: String(index + 1).padStart(10, "0"), ticker: securityId, exchange: "NYSE",
    quote: { status: "fresh", price: 100, quoteDate: decision.date, listedShares: 50 },
    lastFiling: { type: "10-K", date: "2026-01-20", periodEnd: "2025-12-31", accessionNumber: "fixture" },
    latestPeriodEnd: "2025-12-31", marketCap: 5000, size: "mid", broadBenchmark: "SPY", sizeBenchmark: "MDY", datedSic: 7372,
    costs: { entryBps: 10, exitBps: 10, reinvestmentBps: 5 },
    legacy: evaluation, incumbent: evaluation, checkout: evaluation, fundamentalAnchor: null, resolvedShares: 50,
    controls: { revenue: 1000, shares: 50, revenuePerShare: 20, persistenceCash: 5, normalizedCash: 4,
      normalizedRevenueGrowth: 0.02, returnPct: 8 },
  }));
  const entries = forecasts.map(({ securityId, ticker }, index) => ({
    securityId, ticker, entryDate: entry.date, status: index === 1 ? "verified-unfilled" : "filled",
    price: index === 1 ? null : index === 0 ? 50 : 100, quoteDate: index === 1 ? null : entry.date,
    reason: index === 1 ? "halt" : null, source: "Synthetic verified execution evidence",
  }));
  const paths = (from: string, through: string) => ({
    from, through, verifiedBy: "Synthetic event inventory",
    endQuotes: [{ securityId: "parent", quote: quote(through, 70) }, { securityId: "child", quote: quote(through, 20) }],
  });
  const distribution = { type: "distribution", session: distributed, securityId: "parent", childId: "child",
    sharesPerParent: 0.5, source: "Synthetic declared spin-off" } as const;
  const directory = mkdtempSync(join(tmpdir(), "amber-market-checkpoint-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = Buffer.from("Synthetic source delivery with quotes, cash distributions, and benchmark levels.");
  const pin = { name: "market-source.csv", sha256: sha256(source) };
  const file = join(directory, pin.name);
  const retained = new Map<string, Buffer>();
  const evidence: CheckpointEvidence = {
    schemaVersion: 1, quarter: quarter.id, horizon, observedAt: `${portfolioEnd}T22:00:00Z`,
    decisionManifestSha256: "1".repeat(64), entrySha256: "2".repeat(64),
    sources: { wealth: { source: "Synthetic holdings", method: "raw-closes-with-reconciled-actions",
      vintage: portfolioEnd, usage: "Test fixture" } },
    benchmarks: ["SPY", "MDY"].map((id) => ({
      id, convention: "total-return-index", source: "Synthetic total-return level",
      levels: [quote(entry.date, 100), quote(portfolioEnd, id === "SPY" ? 140 : 150)],
    })),
    rows: [{
      securityId: "parent",
      decisionWealth: { ...paths(decision.date, forecastEnd), actions: [
        { type: "split", session: entry.date, securityId: "parent", newPerOld: 2, source: "Synthetic split" },
        { type: "dividend", session: entry.date, securityId: "parent", amount: 1, reinvestAt: quote(entry.date, 50), source: "Synthetic dividend" },
        distribution,
      ] },
      executionWealth: { ...paths(entry.date, portfolioEnd), actions: [distribution] },
    }, { securityId: "cash", netBounds: { lower: 0.1, upper: 0.2, source: "Synthetic documented recovery range" } }],
  };
  const weights = [{ securityId: "parent", weight: 0.5 }, { securityId: "unfilled", weight: 0.3 }, { securityId: "cash", weight: 0.2 }];
  const score = (findRetainedRaw?: (digest: string) => Buffer,
    revision?: Pick<Parameters<typeof scoreProspectiveCheckpoint>[0], "prior" | "entryAncestry" | "entries">) => scoreProspectiveCheckpoint({
    quarter, calendar, decisionManifestSha256: evidence.decisionManifestSha256, entrySha256: evidence.entrySha256,
    forecasts, entries, evidence, directory, portfolios: {
      "checkout-fair-value-gap": { intended: weights },
      "incumbent-fair-value-gap": { intended: [
        { securityId: "parent", weight: 0.3 }, { securityId: "unfilled", weight: 0.5 }, weights[2],
      ] },
      "normalized-cash-yield": { intended: [
        { securityId: "parent", weight: 0.3 }, weights[1], { securityId: "cash", weight: 0.4 },
      ] },
      "eligible-equal-weight": { intended: [
        { securityId: "parent", weight: 0.5 }, { securityId: "unfilled", weight: 0.5 },
      ] },
    },
    now: Date.parse(evidence.observedAt), findRetainedRaw,
    retainRaw(bytes) {
      const digest = sha256(bytes);
      retained.set(digest, bytes);
      return digest;
    },
    ...revision,
  });
  const same = (a: number | null | undefined, b: number) => { assert.ok(a != null && Math.abs(a - b) <= 1e-9); };
  assert.throws(() => score(), /pinned original market source files/);
  evidence.sources.wealth!.supportingFiles = [pin];
  writeFileSync(file, "Changed source bytes");
  assert.throws(() => score(), /Market attachment changed/);
  assert.equal(retained.size, 0);
  writeFileSync(file, source);
  const incomplete = score();
  if (horizon === 3) {
    const previousEntrySha256 = evidence.entrySha256;
    const prior = {
      evidenceSha256: sha256(JSON.stringify(evidence)),
      decisionManifestSha256: evidence.decisionManifestSha256,
      entrySha256: previousEntrySha256,
      result: incomplete,
    };
    evidence.entrySha256 = "3".repeat(64);
    evidence.supersedes = { sha256: prior.evidenceSha256, reason: "Verified original-session entry price." };
    const newEntries = entries.map((row, index) => index === 0 ? { ...row, price: 55 } : row);
    assert.throws(() => score(undefined, { prior, entries: newEntries, entryAncestry: [] }), /verified parent checkpoint/);
    const advanced = score(undefined, { prior, entries: newEntries, entryAncestry: [previousEntrySha256] });
    same(advanced.rows[0].fromExecution?.gross, 80 / 55);
    same(advanced.rows[0].fromDecision?.gross, 1.632);
    evidence.entrySha256 = previousEntrySha256;
    delete evidence.supersedes;
  }
  assert.deepEqual(retained.get(pin.sha256), source);
  assert.equal(incomplete.shareholderReturns?.role, horizon === 5 ? "primary" : "sensitivity");
  same(incomplete.rows[0].fromDecision?.gross, 1.632);
  same(incomplete.rows[0].fromExecution?.gross, 1.6);
  assert.equal(incomplete.shareholderReturns?.unscoredEnterprise.checkout, 3);
  assert.equal(incomplete.shareholderReturns?.publishedEquity.checkout, null);
  assert.equal(incomplete.shareholderReturns?.modeledShareholder.paired, 1);
  const unsettled = incomplete.portfolio!["checkout-fair-value-gap"];
  assert.equal(unsettled.net, null);
  same(unsettled.unfilledWeight, 0.3);
  same(unsettled.unresolvedWeight, 0.2);
  same(unsettled.broad, 1.4);
  same(unsettled.size, 1.5);
  same(unsettled.documentedNetBounds?.lower, unsettled.knownNetContribution + 0.02);
  same(unsettled.documentedNetBounds?.upper, unsettled.knownNetContribution + 0.04);
  const parent = incomplete.rows[0].fromExecution!.net!;
  const spread = 0.2 * (parent - 1);
  const bounded = incomplete.terminalNetWealthDifferences!["fair-value-gap"];
  same(bounded.checkoutMinusIncumbent?.lower, spread);
  same(bounded.checkoutMinusIncumbent?.upper, spread);
  same(bounded.checkoutMinusNormalized?.lower, 0.2 * (parent - 0.2));
  same(bounded.checkoutMinusNormalized?.upper, 0.2 * (parent - 0.1));
  delete evidence.rows[1].netBounds;
  const unbounded = score();
  const limits = unbounded.terminalNetWealthDifferences!["fair-value-gap"];
  assert.deepEqual(limits.checkoutMinusIncumbent, bounded.checkoutMinusIncumbent);
  assert.equal(limits.checkoutMinusNormalized?.lower, null);
  same(limits.checkoutMinusNormalized?.upper, 0.2 * parent);
  same(limits.checkoutMinusNormalized?.unboundedReferenceWeight, 0.2);
  same(limits.checkoutMinusEqual?.lower, -0.2);
  assert.equal(limits.checkoutMinusEqual?.upper, null);
  same(limits.checkoutMinusEqual?.unboundedCandidateWeight, 0.2);
  const inspect = (result: typeof unbounded) => reviewMaturedCohorts({ calendar, now: Date.parse(evidence.observedAt), minimumMaturedCohorts: 4,
    cohorts: [{ quarter, digest: evidence.decisionManifestSha256, model: "checkout", prior: "incumbent", investigateDrift: false,
      checkpoints: [{ schemaVersion: 1, quarter: quarter.id, decisionManifestSha256: evidence.decisionManifestSha256,
        entrySha256: evidence.entrySha256, evidenceSha256: sha256(JSON.stringify(evidence)), recordedAt: evidence.observedAt,
        calendarSha256: pin.sha256, scorerSha256: pin.sha256, runtime: process.version, result }],
    }],
  }).pairedEvidence.find((row) => row.horizon === horizon)!.targets;
  const annualize = (growth: number) => 100 * (growth ** (
    365.2425 * 86_400_000 / (Date.parse(portfolioEnd) - Date.parse(entry.date))
  ) - 1);
  const calibrationReview = inspect(incomplete).find(({ target }) => target === "modeled-shareholder-return");
  const calibration = incomplete.shareholderReturns!.calibration!.modeledShareholder;
  assert.equal(calibration.commonSampleSecurities, 3);
  assert.equal(calibration.unresolvedSecurities, 2);
  assert.deepEqual(calibrationReview?.forecastDiagnostics?.[0].calibration, calibration);
  assert.equal(calibrationReview?.returnCalibration?.cohortsWithObservedCommonReturns, 1);
  assert.equal(calibrationReview?.returnCalibration?.status, "below-monitoring-floor");
  assert.equal(calibrationReview?.returnCalibration?.role, horizon === 5 ? "primary-five-year" : "horizon-sensitivity");

  if (horizon === 5) {
    const years = [2014, 2015, 2020, 2021, 2022];
    const ranges = [[-3, -1], [-5, 2], [0, 0], [1, 6], [-7, 7]];
    const sessions = [...new Set(years.flatMap((year) =>
      [`${year}-12-31`, `${year + 1}-01-04`, `${year + 5}-12-31`, `${year + 6}-01-04`]))].sort().map(close);
    const reviewCalendar = new ResearchCalendar(sessions, "2014-01-01", "2028-04-01");
    const cohorts = years.map((year, index) => {
      const formation = { id: `${year}q4`, decision: close(`${year}-12-31`), entry: close(`${year + 1}-01-04`) };
      const result = structuredClone(incomplete);
      result.dates = checkpointSessions(formation, reviewCalendar, horizon);
      result.observedAt = result.dates.execution!.closeAt;
      const sample = result.shareholderReturns!.calibration!.modeledShareholder;
      const [lower, upper] = ranges[index];
      sample.unresolvedSecurities = index === 4 ? 3 : index === 2 ? 0 : 1;
      sample.comparisons.checkoutMinusIncumbent.fullSampleMaeDifferenceBoundsPctPoints = { lower, upper };
      return { quarter: formation, digest: evidence.decisionManifestSha256, model: "checkout", prior: "incumbent", investigateDrift: false,
        checkpoints: [{ schemaVersion: 1 as const, quarter: formation.id, decisionManifestSha256: evidence.decisionManifestSha256,
          entrySha256: evidence.entrySha256, evidenceSha256: sha256(formation.id), recordedAt: result.observedAt,
          calendarSha256: pin.sha256, scorerSha256: pin.sha256, runtime: process.version, result }] };
    });
    const review = reviewMaturedCohorts({ cohorts, calendar: reviewCalendar, now: Date.parse("2028-02-01T12:00:00Z"), minimumMaturedCohorts: 4 })
      .pairedEvidence.find(({ horizon }) => horizon === 5);
    const summary = review?.targets.find(({ target }) => target === "modeled-shareholder-return")?.returnCalibration;
    assert.equal(summary?.cohortsWithCommonForecasts, 5);
    assert.equal(summary?.cohortsWithObservedCommonReturns, 4);
    assert.equal(summary?.fullyObservedCohorts, 1);
    assert.equal(summary?.disjointCohortsWithObservedCommonReturns, 2);
    assert.equal(summary?.status, "descriptive-cohort-comparison");
    assert.deepEqual(summary?.comparisons.checkoutMinusIncumbent, {
      cohortsWithBounds: 5,
      averageMaeDifferenceBoundsPctPoints: { lower: -2.8, upper: 2.8 },
      disjointAverageMaeDifferenceBoundsPctPoints: { cohorts: 2, lower: -6, upper: 4.5 },
    });
    assert.equal(review?.targets.find(({ target }) => target === "published-equity-return")?.returnCalibration, undefined);
  }
  const boundedReview = inspect(incomplete).find(({ target }) => target === "fair-value-gap-wealth");
  const benchmarkBounds = boundedReview?.benchmarkExcessBounds[0];
  assert.equal(benchmarkBounds?.quarter, quarter.id);
  same(benchmarkBounds?.checkout?.unresolvedWeight, 0.2);
  same(benchmarkBounds?.checkout?.broad?.lower,
    annualize(unsettled.knownNetContribution + 0.02) - annualize(1.4));
  same(benchmarkBounds?.checkout?.size?.upper,
    annualize(unsettled.knownNetContribution + 0.04) - annualize(1.5));
  assert.ok(benchmarkBounds?.normalizedCashYield?.size);
  const review = inspect(unbounded).find(({ target }) => target === "fair-value-gap-wealth");
  assert.equal(review?.checkoutMinusIncumbent, null);
  assert.equal(review?.controls["eligible-equal-weight"].cohorts, 0);
  assert.deepEqual(review?.terminalNetWealthDifferences, [{ quarter: quarter.id, ...limits }]);
  assert.equal(review?.benchmarkExcessBounds[0].checkout, null);
  assert.ok(review?.benchmarkExcessBounds[0].eligibleEqualWeight?.broad);
  evidence.rows[1].executionWealth = {
    from: entry.date, through: portfolioEnd, verifiedBy: "Synthetic cash settlement",
    actions: [{ type: "exit", session: portfolioEnd, securityId: "cash", cash: { dollarsPerOld: 15, receivedDate: portfolioEnd },
      source: "Synthetic legal closing and same-day receipt" }],
    endQuotes: [],
  };
  rmSync(file);
  const settled = score((digest) => retained.get(digest)!);
  same(settled.rows[2].fromExecution?.gross, 0.15);
  same(settled.portfolio?.["checkout-fair-value-gap"].net, unsettled.knownNetContribution + 0.2 * 0.15 / 1.001);
  same(settled.portfolio?.["checkout-fair-value-gap"].unresolvedWeight, 0);
  same(settled.terminalNetWealthDifferences?.["fair-value-gap"].checkoutMinusIncumbent?.lower, spread);
  const completeReview = inspect(settled);
  const completeRanking = completeReview.find(({ target }) => target === "fair-value-gap-wealth");
  const annualValue = (id: string) => annualize(settled.portfolio![id].net!);
  assert.equal(completeRanking?.measure, "annualized-return-pct-points");
  same(completeRanking?.controls["eligible-equal-weight"].checkoutMinusControl,
    annualValue("checkout-fair-value-gap") - annualValue("eligible-equal-weight"));
  same(completeRanking?.controls["normalized-cash-yield"].incumbentMinusControl,
    annualValue("incumbent-fair-value-gap") - annualValue("normalized-cash-yield"));
  const calibratedReturn = completeReview.find(({ target }) => target === "modeled-shareholder-return");
  const rawReturn = settled.shareholderReturns!.modeledShareholder;
  same(calibratedReturn?.controls["flat-10-percent"].checkoutMinusControl, rawReturn.checkout!.mae - rawReturn.controls.primary!.mae);
  evidence.benchmarks = evidence.benchmarks.filter(({ id }) => id !== "MDY");
  const withoutSize = inspect(score((digest) => retained.get(digest)!)).find(({ target }) => target === "fair-value-gap-wealth");
  assert.equal(withoutSize?.benchmarkExcessBounds[0].checkout?.size, null);
  same(withoutSize?.benchmarkExcessBounds[0].checkout?.broad?.lower, annualValue("checkout-fair-value-gap") - annualize(1.4));

  const actionsSource = Buffer.from("Sponsor disclosure for the distribution and split.");
  const actionsPin = { name: "sponsor.txt", sha256: sha256(actionsSource) };
  writeFileSync(join(directory, actionsPin.name), actionsSource);
  const mdy: BenchmarkInputs = {
    schemaVersion: 1, id: "MDY", currency: "USD", closeBasis: "nominal-regular-session-close",
    cashBasis: "post-split-share", closeSource: "Cross-checked closing prices", actionSource: "Sponsor distributions and splits",
    closeSourceSha256s: [pin.sha256], actionSourceSha256s: [actionsPin.sha256],
    actionCoverage: { from: decision.date, through: portfolioEnd },
    closes: [decision.date, entry.date, distributed, forecastEnd, portfolioEnd].map((session, index) =>
      ({ session, close: [100, 110, 55, 55, 75][index] })),
    actions: [{ session: decision.date, cashPerShare: 2 }, { session: distributed, newPerOld: 2, cashPerShare: 5.5 }],
  };
  const attachBenchmarks = (...inputs: BenchmarkInputs[]) => {
    const benchmarks = inputs.map((input, index) => {
      const bytes = Buffer.from(JSON.stringify(input));
      const benchmark = { name: `MDY-inputs-${index}.json`, sha256: sha256(bytes) };
      writeFileSync(join(directory, benchmark.name), bytes);
      return benchmark;
    });
    evidence.benchmarkInputs = benchmarks;
    evidence.sources.wealth!.supportingFiles = [pin, actionsPin, ...benchmarks];
    return benchmarks;
  };
  const [benchmark] = attachBenchmarks(mdy);
  evidence.rows[1].executionWealth = {
    from: entry.date, through: portfolioEnd, verifiedBy: "Synthetic early cash settlement",
    actions: [{ type: "exit", session: distributed, securityId: "cash", cash: { dollarsPerOld: 15, receivedDate: distributed },
      source: "Synthetic transaction documents and verified account disbursement" }],
    endQuotes: [],
  };
  const fromRaw = score((digest) => retained.get(digest)!);
  assert.deepEqual(fromRaw.benchmarkReconstruction, [{ id: "MDY", from: decision.date, through: portfolioEnd, sessions: 5,
    distributions: 2, splits: 1, inputSha256: benchmark.sha256 }]);
  assert.ok(retained.has(actionsPin.sha256) && retained.has(benchmark.sha256));
  same(fromRaw.portfolio!["checkout-fair-value-gap"].size, 1.5);
  const cashGrowth = (15 / 100) * (75 / 55);
  same(fromRaw.rows[2].fromExecution?.gross, cashGrowth);
  same(fromRaw.rows[2].fromExecution?.net, cashGrowth * (1 - 0.001) / ((1 + 0.001) * (1 + 0.0005)));
  rmSync(join(directory, benchmark.name));
  rmSync(join(directory, actionsPin.name));
  assert.deepEqual(score((digest) => retained.get(digest)!), fromRaw);

  const window = (from: string, through: string) => ({
    ...mdy, actionCoverage: { from, through },
    closes: mdy.closes.filter(({ session }) => from <= session && session <= through),
    actions: mdy.actions.filter(({ session }) => from <= session && session <= through),
  });
  const early = window(decision.date, distributed);
  const late = window(distributed, portfolioEnd);
  const segments = attachBenchmarks(late, early);
  const stitched = score((digest) => retained.get(digest)!);
  assert.deepEqual(stitched.benchmarkReconstruction, [{ id: "MDY", from: decision.date, through: portfolioEnd, sessions: 5,
    distributions: 2, splits: 1, inputSha256s: segments.map(({ sha256 }) => sha256).sort() }]);
  assert.deepEqual(stitched.portfolio, fromRaw.portfolio);
  assert.deepEqual(stitched.rows, fromRaw.rows);
  for (const segment of segments) rmSync(join(directory, segment.name));
  assert.deepEqual(score((digest) => retained.get(digest)!), stitched);

  attachBenchmarks(window(decision.date, entry.date), late);
  assert.deepEqual(score((digest) => retained.get(digest)!).portfolio, fromRaw.portfolio);
  attachBenchmarks(window(decision.date, entry.date), window(forecastEnd, portfolioEnd));
  assert.throws(() => score((digest) => retained.get(digest)!), /omit a registered session/);
  attachBenchmarks(early, { ...late, actions: [] });
  assert.throws(() => score((digest) => retained.get(digest)!), /windows disagree/);
  attachBenchmarks(early, { ...late, closes: [{ session: distributed, close: 56 }, ...late.closes.slice(1)] });
  assert.throws(() => score((digest) => retained.get(digest)!), /windows disagree/);

  attachBenchmarks({ ...mdy, closes: mdy.closes.filter(({ session }) => session !== distributed) });
  assert.throws(() => score((digest) => retained.get(digest)!), /cover each registered session/);
  attachBenchmarks({ ...mdy, actionSourceSha256s: ["f".repeat(64)] });
  assert.throws(() => score((digest) => retained.get(digest)!), /records are missing or unpinned/);
  attachBenchmarks(mdy);
  evidence.benchmarks.push({ id: "MDY", convention: "total-return-index", source: "Supplied track", levels: [] });
  assert.throws(() => score((digest) => retained.get(digest)!), /Unregistered or unverified total-return benchmark/);
});
