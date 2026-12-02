import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewFrozenFutureFairValues, scoreFrozenFutureFairValues } from "../scripts/valuation-research-fair-value-checkpoint.ts";

const formation = "2020-06-30";
const through = "2025-06-30";
const row = {
  securityId: "class-a", issuerId: "issuer-a", marketCap: 1000,
  quote: { status: "fresh" as const, price: 100, quoteDate: formation, listedShares: 10 },
  futureFairValue: {
    status: "eligible" as const,
    incumbent: { intrinsic: { 3: null, 5: 180, 7: null }, marketAnchored: { 3: null, 5: 185, 7: null } },
    checkout: { intrinsic: { 3: null, 5: 188, 7: null }, marketAnchored: { 3: null, 5: 190, 7: null } },
  },
};
const path = { from: formation, through, verifiedBy: "pinned original market sources",
  endQuotes: [{ securityId: row.securityId, quote: { session: through, close: 100, source: "raw close" } }],
  actions: [
    { type: "split" as const, securityId: row.securityId, session: "2022-03-04", newPerOld: 2, source: "original split notice" },
    { type: "dividend" as const, securityId: row.securityId, session: "2024-03-04", amount: 8, source: "cash distribution",
      reinvestAt: { session: "2024-03-04", close: 80, source: "raw close" } },
  ],
};

test("price accuracy uses the decision close and original share units without reinvesting dividends", () => {
  const score = scoreFrozenFutureFairValues([row], 5, formation, through, () => path)!;
  assert.equal(score.comparisons.checkoutMarketAnchor.incumbentMaePp, 20);
  assert.equal(score.comparisons.checkoutMarketAnchor.candidateMaePp, 10);
  assert.equal(score.comparisons.checkoutMarketAnchor.unchangedPriceMaePp, 100);
  assert.equal(score.comparisons.checkoutIntrinsic.candidateMaePp, 12);
  assert.deepEqual(score.largestCheckoutMarketAnchorErrors, [{
    securityId: row.securityId, formationCapWeight: 1, incumbentErrorContributionPp: 20, checkoutErrorContributionPp: 10,
  }]);
});

test("missing or changed share classes retain their cap weights and leave price scoring unresolved", () => {
  const second = { ...row, securityId: "class-b", issuerId: "issuer-b", marketCap: 2000 };
  const third = { ...row, securityId: "class-c", issuerId: "issuer-c", marketCap: 500 };
  const score = scoreFrozenFutureFairValues([row, second, third], 5, formation, through, (id) => {
    if (id === row.securityId) return path;
    if (id === second.securityId) return {
      ...path, endQuotes: [{ ...path.endQuotes[0], securityId: id }],
      actions: [{ type: "distribution", securityId: id, session: "2024-03-04", childId: "spin-off",
        sharesPerParent: 1, source: "original issuer evidence" }],
    };
    return undefined;
  })!;
  assert.equal(score.eligibleMarketCap, 3500);
  assert.deepEqual(score.outcomeCoverage["changed-security-or-business-scope"], { issuers: 1, marketCap: 2000 });
  assert.deepEqual(score.outcomeCoverage["missing-verified-decision-path"], { issuers: 1, marketCap: 500 });
  assert.equal(score.comparisons.checkoutMarketAnchor.formations[0].matchedMarketCap, 1000);
  assert.equal(scoreFrozenFutureFairValues([row], 1, formation, through, () => path), null);
  assert.equal(scoreFrozenFutureFairValues([{ ...row, futureFairValue: undefined }], 5, formation, through, () => path), null);
});

test("fixed growth controls use the paired forecast sample, with a separate largest-company score", () => {
  const large = { ...row, marketCap: 200_000_000_000 };
  const unresolved = { ...row, securityId: "class-b", issuerId: "issuer-b", marketCap: 100_000_000_000 };
  const missingBaseline = { ...row, securityId: "class-c", issuerId: "issuer-c", marketCap: 300_000_000_000,
    futureFairValue: { ...row.futureFairValue, incumbent: null } };
  const score = scoreFrozenFutureFairValues([large, unresolved, missingBaseline], 5, formation, through,
    (id) => id === large.securityId ? path : undefined)!;
  const [four, eight] = score.priceGrowthControls;
  assert.equal(four.annualPriceGrowthBps, 400);
  assert.equal(eight.annualPriceGrowthBps, 800);
  assert.equal(four.atLeast100B.matchedMarketCap, large.marketCap);
  assert.equal(four.atLeast100B.checkoutMarketAnchorMaePp, 10);
  assert.ok(Math.abs(four.atLeast100B.priceGrowthMaePp! - (200 - 100 * 1.04 ** 5)) < 1e-10);
  const bounds = four.atLeast100B.checkoutAnchorMinusPriceGrowthBoundsPp!;
  assert.ok(bounds.lower < bounds.upper && bounds.upper < 0);
  const review = reviewFrozenFutureFairValues([{ quarter: "2020q2", score }], 4)!;
  assert.deepEqual(review.coverage[0].priceGrowthControls, score.priceGrowthControls);
});

test("review weights formation dates equally and reports disjoint windows and repeat issuers", () => {
  const first = scoreFrozenFutureFairValues([row], 5, formation, through, () => path)!;
  const second = {
    ...first, formation: "2021-06-30", through: "2026-06-30",
    comparisons: { ...first.comparisons, checkoutMarketAnchor: { ...first.comparisons.checkoutMarketAnchor, candidateMaePp: 40 } },
  };
  const report = reviewFrozenFutureFairValues([{ quarter: "2020q2", score: first }, { quarter: "2021q2", score: second }], 4)!;
  assert.equal(report.status, "below-monitoring-floor");
  assert.equal(report.averageAcrossFormations.checkoutMarketAnchorMaePp, 25);
  assert.equal(report.averageAcrossFormations.pairedIssuerFormations, 2);
  assert.equal(report.averageAcrossFormations.distinctIssuers, 1);
  assert.deepEqual(report.disjointFormations.cohorts, ["2020q2"]);
  assert.equal(report.disjointFormations.checkoutMarketAnchorMaePp, 10);
});
