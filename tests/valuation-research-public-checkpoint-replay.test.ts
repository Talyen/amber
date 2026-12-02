import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { scoreFrozenFutureFairValues } from "../scripts/valuation-research-fair-value-checkpoint.ts";
import { reviewMaturedCohorts } from "../scripts/valuation-research-public-matured-review.ts";
import { scorePublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-replay.ts";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";

// Each synthetic case is captured from the canonical e67d9eb scorer and
// independently compared to the replay before publication of the fixture.
for (const horizon of [3, 5, 7, "sec"]) test(`public checkpoint replay matches canonical year ${horizon}`, () => {
  const { input, calendar, objects, expected } = JSON.parse(gunzipSync(readFileSync(
    new URL(`./fixtures/public-checkpoint-replay-${horizon}.json.gz`, import.meta.url))).toString());
  const findRetainedRaw = (hash: string) => {
    assert.ok(Object.hasOwn(objects, hash), `Missing fixture object ${hash}`);
    const bytes = Buffer.from(objects[hash], "base64");
    assert.equal(sha256(bytes), hash);
    return bytes;
  };
  const actual = scorePublicCheckpointReplay({ ...input, calendar: new ResearchCalendar(calendar.sessions, calendar.from, calendar.through),
    directory: "", retainRaw: sha256, findRetainedRaw });
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
  if (horizon === "sec") assert.equal(actual.fundamentals?.cashFlowPerShare.paired, 1);
  else assert.ok(actual.actualCoveragePortfolioWealth);
});

test("public fair-value checkpoint uses only the decision price in formation share units", () => {
  const { input, calendar, objects } = JSON.parse(gunzipSync(readFileSync(
    new URL("./fixtures/public-checkpoint-replay-3.json.gz", import.meta.url))).toString());
  const calendarInstance = new ResearchCalendar(calendar.sessions, calendar.from, calendar.through);
  const retained = (hash: string) => {
    assert.ok(Object.hasOwn(objects, hash));
    const bytes = Buffer.from(objects[hash], "base64");
    assert.equal(sha256(bytes), hash);
    return bytes;
  };
  const evaluation = { intrinsic: { 3: 130, 5: 160, 7: 190 }, marketAnchored: { 3: 120, 5: 150, 7: 180 } };
  input.forecasts[0].futureFairValue = { status: "eligible", incumbent: evaluation,
    checkout: { intrinsic: { 3: 150, 5: 170, 7: 200 }, marketAnchored: { 3: 140, 5: 160, 7: 190 } } };
  const run = () => scorePublicCheckpointReplay({ ...input, calendar: calendarInstance,
    directory: "", retainRaw: sha256, findRetainedRaw: retained });
  const claim = input.evidence.rows.find((row: { securityId: string }) => row.securityId === input.forecasts[0].securityId);
  assert.ok(claim?.decisionWealth);

  // The original fixture includes a spin-off, which withholds a comparable price.
  const splitOff = run().futureFairValue;
  assert.ok(splitOff);
  assert.equal(splitOff.outcomeCoverage["changed-security-or-business-scope"].issuers, 1);
  assert.equal(splitOff.comparisons.checkoutIntrinsic.formations[0].paired, 0);

  claim.decisionWealth.actions = claim.decisionWealth.actions.filter((action: { type: string }) => action.type !== "distribution");
  claim.decisionWealth.endQuotes = claim.decisionWealth.endQuotes.filter((row: { securityId: string }) => row.securityId === "parent");
  const measured = run().futureFairValue;
  assert.ok(measured);
  assert.equal(measured.role, "future-fair-value-price-only");
  assert.equal(measured.outcomeCoverage.measured.issuers, 1);
  // A 2-for-1 split converts the $70 end close to $140 per formation share.
  assert.equal(measured.comparisons.checkoutIntrinsic.formations[0].paired, 1);
  assert.equal(measured.comparisons.checkoutIntrinsic.incumbentMaePp, 10);
  assert.equal(measured.comparisons.checkoutIntrinsic.candidateMaePp, 10);
  assert.equal(measured.comparisons.checkoutMarketAnchor.candidateMaePp, 0);
  assert.equal(measured.comparisons.checkoutMarketAnchor.unchangedPriceMaePp, 40);

  const dividend = claim.decisionWealth.actions.find((action: { type: string }) => action.type === "dividend");
  dividend.amount = 2;
  assert.deepEqual(run().futureFairValue, measured, "Payouts must not change price-only scoring.");
  delete claim.decisionWealth;
  assert.equal(run().futureFairValue?.outcomeCoverage["missing-verified-decision-path"].issuers, 1);
  assert.throws(() => scorePublicCheckpointReplay({ ...input, calendar: calendarInstance, directory: "", retainRaw: sha256,
    findRetainedRaw: () => Buffer.from("tampered source") }), /hash|digest|changed|mismatch/i);
});

test("one-year public checkpoint retains its legacy output shape", () => {
  const { input, calendar, objects } = JSON.parse(gunzipSync(readFileSync(
    new URL("./fixtures/public-checkpoint-replay-sec.json.gz", import.meta.url))).toString());
  input.forecasts[0].futureFairValue = { status: "formation-input-unavailable", incumbent: null, checkout: null };
  const actual = scorePublicCheckpointReplay({ ...input, calendar: new ResearchCalendar(calendar.sessions, calendar.from, calendar.through),
    directory: "", retainRaw: sha256, findRetainedRaw: (hash: string) => Buffer.from(objects[hash], "base64") });
  assert.equal(Object.hasOwn(actual, "futureFairValue"), false);
});


test("public quarterly review includes measured price-only evidence and excludes stale calendars", () => {
  const { input, calendar } = JSON.parse(gunzipSync(readFileSync(
    new URL("./fixtures/public-matured-ranking-parity.json.gz", import.meta.url))).toString());
  for (const [index, cohort] of input.cohorts.slice(0, 2).entries()) {
    const receipt = cohort.checkpoints[0];
    const formation = cohort.quarter.decision.date;
    const through = receipt.result.dates.decision.date;
    const values = { intrinsic: { 3: 120, 5: 130, 7: 140 }, marketAnchored: { 3: 110, 5: 120, 7: 130 } };
    const forecasts = [{ securityId: `security-${index}`, issuerId: `issuer-${index}`, marketCap: 1000,
      quote: { status: "fresh" as const, price: 100, quoteDate: formation, listedShares: 10 },
      futureFairValue: { status: "eligible" as const, incumbent: values, checkout: values } }];
    receipt.result.futureFairValue = scoreFrozenFutureFairValues(forecasts, 3, formation, through, () => ({
      from: formation, through, verifiedBy: "Synthetic verified source", actions: [],
      endQuotes: [{ securityId: forecasts[0].securityId, quote: { session: through, close: 110, source: "Synthetic quote" } }],
    }));
  }
  const first = input.cohorts[0];
  // Price-only observations must count as measured even without a wealth/fundamentals result.
  first.checkpoints[0].result.rows = [];
  input.cohorts[1].checkpoints[0].result.dates.decision.date = "2000-01-01";
  const review = reviewMaturedCohorts({ ...input, calendar: new ResearchCalendar(calendar.sessions, calendar.from, calendar.through) });
  assert.equal(review.cohortStatus.find((row) => row.quarter === first.quarter.id)?.horizons.find((row) => row.horizon === 3)?.status, "measured");
  assert.equal(review.cohortStatus.find((row) => row.quarter === input.cohorts[1].quarter.id)?.horizons.find((row) => row.horizon === 3)?.status,
    "calendar-reconciliation-required");
  const group = review.pairedEvidence.find((row) => row.incumbent === first.prior && row.checkout === first.model && row.horizon === 3);
  assert.ok(group?.futureFairValue);
  assert.deepEqual(group.futureFairValue.coverage.map(({ quarter }) => quarter), [first.quarter.id]);
  assert.deepEqual(group.futureFairValue.averageAcrossFormations.cohorts, [first.quarter.id]);
});
