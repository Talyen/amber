import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const archive = ".valuation-backtest/snapshots/objects";
const research = "research/valuation";
const receiptPath = join(research, "formation-floor-receipt.json");
const [mode = "verify"] = process.argv.slice(2);
if (!["verify", "write"].includes(mode) || process.argv.length > 3) {
  throw new Error("Usage: node scripts/valuation-research-formation-floor.mjs [verify|write]");
}

const formations = [
  ["2014-06-30", "cohorts/ivv-2014q2/cash-outcome-receipt.json"],
  ["2014-09-30", "cohorts/ivv-2014q3/cash-outcome-receipt.json"],
  ["2014-12-31", "cohorts/ivv-2014q4/cash-outcome-receipt.json"],
  ["2015-03-31", "cohorts/ivv-2015q1/fundamental-outcome-receipt.json"],
  ["2020-06-30", "pilots/spy-2020q2/fundamental-cash-alignment-receipt.json"],
  ["2020-09-30", "cohorts/spy-2020q3/cash-outcome-receipt.json"],
  ["2020-12-31", "cohorts/spy-2020q4/cash-outcome-receipt.json"],
  ["2021-03-31", "cohorts/spy-2021q1/cash-outcome-receipt.json"],
];

const targets = [
  { name: "revenue", scoreKey: "revenue", observed: "revenue", scale: "revenue",
    forecasts: ["forecastRevenue", "persistenceRevenue", "normalizedRevenue"] },
  { name: "cashFlowPerShare", scoreKey: "cash-flow-per-share", observed: "cashFlowPerFormationShare", scale: "revenuePerShare",
    forecasts: ["forecastCash", "persistenceCash", "normalizedCash"] },
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const issuerIds = (cases) => new Set(cases.map(({ issuerId }) => issuerId));
const latestAcceptance = (cases) => cases.map(({ acceptedAt }) => acceptedAt).sort().at(-1);
const methods = ["incumbent", "persistence", "normalized"];

const cohorts = formations.map(([formation, receipt]) => {
  const receiptBytes = readFileSync(join(research, receipt));
  const original = JSON.parse(receiptBytes);
  const { sha256: scoreSha256 } = original.report ?? original.reports.cash;
  const archivedBytes = readFileSync(join(archive, scoreSha256));
  assert.equal(sha256(archivedBytes), scoreSha256, "archived score");
  const score = JSON.parse(archivedBytes);
  assert.equal(score.decisionDate, formation);
  assert.equal(score.forecastSha256, original.forecastSha256);
  const forecastBytes = readFileSync(join(archive, score.forecastSha256));
  assert.equal(sha256(forecastBytes), score.forecastSha256, "archived forecast");
  const forecast = JSON.parse(forecastBytes);
  assert.equal(forecast.decisionDate, formation);
  assert.ok(forecast.rows.every((row) => !("actuals" in row)));
  const { metrics } = score.aggregate.find(({ horizon }) => horizon === 5);
  const summary = { formation, receipt, receiptSha256: sha256(receiptBytes), scoreSha256, coverage: score.coverage };

  const matched = Object.fromEntries(targets.map((target) => {
    const cases = score.rows.flatMap((row) => {
      const path = row.paths.find(({ horizon }) => horizon === 5);
      const actual = row.actuals.find(({ horizon }) => horizon === 5);
      if (!path || target.forecasts.some((key) => path[key] == null) ||
          actual?.[target.observed] == null || !(row.anchor?.[target.scale] > 0)) return [];
      assert.equal(row.route, "operating");
      assert.match(row.issuerId, /^\d{10}$/);
      assert.ok(Number.isFinite(Date.parse(actual.target.acceptedAt)));
      return [{ issuerId: row.issuerId, stage: row.stage, acceptedAt: actual.target.acceptedAt,
        absoluteErrors: target.forecasts.map((key) => Math.abs(path[key] - actual[target.observed]) / row.anchor[target.scale]),
      }];
    });
    const metric = metrics[target.scoreKey];
    assert.equal(cases.length, metric.pairedRows);
    assert.equal(issuerIds(cases).size, cases.length, `duplicate issuer within formation ${formation}`);
    for (const [index, method] of methods.entries()) {
      const errors = cases.map(({ absoluteErrors }) => absoluteErrors[index]).sort((a, b) => a - b);
      const maePct = 100 * errors.reduce((sum, error) => sum + error, 0) / cases.length;
      assert.ok(Math.abs(metric[method].maePctOfFormationScale - maePct) < 1e-10, `score mismatch for ${formation} ${target.name} ${method}`);
    }
    summary[target.name] = {
      distinctIssuers: cases.length,
      latestPairedAcceptanceAt: latestAcceptance(cases),
      stages: Object.fromEntries([...Map.groupBy(cases, ({ stage }) => stage)].map(([stage, rows]) => [stage, rows.length])),
      meanAbsoluteErrorPctOfFormationScale: Object.fromEntries(methods.map((method) =>
        [method, metric[method].maePctOfFormationScale])),
    };
    return [target.name, cases];
  }));
  return { summary, matched };
});

function summarizeBlock(block) {
  const summary = {
    firstFormation: block[0].summary.formation,
    lastFormation: block.at(-1).summary.formation,
    formationQuarters: block.length,
  };
  const matched = Object.fromEntries(targets.map(({ name }) => {
    const cases = block.flatMap((cohort) => cohort.matched[name]);
    summary[name] = {
      distinctIssuers: issuerIds(cases).size,
      positiveCashFlowDistinctIssuers: issuerIds(cases.filter(({ stage }) => stage === "positive-cash-flow")).size,
      latestPairedAcceptanceAt: latestAcceptance(cases),
    };
    return [name, cases];
  }));
  return { summary, matched };
}

const early = summarizeBlock(cohorts.slice(0, 4));
const late = summarizeBlock(cohorts.slice(4));
for (const { name } of targets) {
  assert.ok(early.summary[name].latestPairedAcceptanceAt < late.summary.firstFormation + "T00:00:00.000Z");
}
const summaries = cohorts.map(({ summary }) => summary);
const minimumDistinctIssuersInAnyFiveYearFormation = {
  revenue: Math.min(...summaries.map(({ revenue }) => revenue.distinctIssuers)),
  cashFlowPerShare: Math.min(...summaries.map(({ cashFlowPerShare }) => cashFlowPerShare.distinctIssuers)),
  positiveFormationCashFlow: Math.min(...summaries.map(({ cashFlowPerShare }) => cashFlowPerShare.stages["positive-cash-flow"])),
};
assert.ok(Object.values(minimumDistinctIssuersInAnyFiveYearFormation).every((count) => count >= 30));
const floor = {
  formationQuarters: cohorts.length,
  nonoverlappingFiveYearDevelopmentBlocks: 2,
  minimumDistinctIssuersInAnyFiveYearFormation,
  crossBlockIssuerOverlap: Object.fromEntries(targets.map(({ name }) => {
    const first = issuerIds(early.matched[name]);
    const second = issuerIds(late.matched[name]);
    return [name, [...first].filter((issuer) => second.has(issuer)).length];
  })),
  distinctIssuersAcrossBlocks: Object.fromEntries(targets.map(({ name }) =>
    [name, issuerIds([...early.matched[name], ...late.matched[name]]).size])),
};

const receipt = {
  schemaVersion: 1,
  capturedAt: new Date().toISOString(),
  evidenceClass: "Descriptive large-cap operating-company development results",
  coverageDecision: "Eight formation quarters, two separate five-year development blocks and the distinct-issuer floor are verified for these first-reported operating outcomes.",
  inputGuards: "The replay uses pre-cutoff formation inputs and pins forecasts before attaching first-reported outcomes. Within blocks the same issuers and many outcome periods repeat. The two blocks use separate date windows with overlapping issuer identities.",
  blocks: [early.summary, late.summary],
  floor,
  formations: summaries,
  remainingGates: "Broader accounting comparability, eligible independent data and the historical wealth and ranking gates remain open. Promotion requires a separate independent pass.",
};
if (mode === "write") {
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
} else {
  const stored = JSON.parse(readFileSync(receiptPath));
  assert.ok(Number.isFinite(Date.parse(stored.capturedAt)), "invalid receipt capture timestamp");
  assert.deepEqual({ ...receipt, capturedAt: stored.capturedAt }, stored);
}
console.log(JSON.stringify(floor, null, 2));
