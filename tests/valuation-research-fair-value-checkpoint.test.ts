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
