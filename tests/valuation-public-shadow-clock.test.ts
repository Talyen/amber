import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  isRegisteredPublicFreezeTime, prospectiveQuarter, readProspectiveCalendar,
} from "../scripts/valuation-research-prospective-clock.ts";
import { selectTopFifth } from "../scripts/valuation-research-portfolio.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { publicCloseListingFile, readPublicCloseListingCheck } from "../scripts/valuation-research-live-source.ts";
import { captureIdentitySources, identitySourceDirectory, identitySourceReceipt } from "../scripts/valuation-research-prospective-identity-sources.ts";
import { publicActualCoveragePolicy, publicActualCoverageRankings, publicEqualWeightControls, publicEqualWeightPolicy,
  publicIncumbentComparisons, publicIncumbentRankingPolicy, publicRankWeightedPortfolios, publicRankWeightPolicy,
  publicShadowPortfolios } from "../scripts/valuation-research-public-portfolio-controls.ts";
import { publicNeutralRankings } from "../scripts/valuation-research-public-neutral-rankings.ts";
import { publicPreparationDirectory, retainPublicPreparation,
  selectPublicPreparation } from "../scripts/valuation-research-public-shadow-preparation.ts";
import { publicShadowQuarterlyReviewPlan, runPublicShadowQuarterlyReview } from "../scripts/valuation-research-public-shadow-review.ts";
import { publicProfitabilityFormation, publicProfitabilityPolicy, profitabilityRegistration } from "../scripts/valuation-research-public-profitability.ts";
import { readNportValuations } from "../scripts/valuation-research-roster.ts";

test("an N-PORT Other right stays outside the common-stock roster", () => {
  const equity = "<invstOrSec><name>Example</name><cusip>037833100</cusip><assetCat>EC</assetCat>" +
    "<payoffProfile>Long</payoffProfile><valUSD>100</valUSD><pctVal>99</pctVal></invstOrSec>";
  const other = "<invstOrSec><name>Example right</name><cusip>436CVR021</cusip><assetConditional assetCat=\"OTHER\" desc=\"Right\"/>" +
    "<payoffProfile>Long</payoffProfile><valUSD>1</valUSD><pctVal>1</pctVal></invstOrSec>";
  const xml = `<formData><repPdDate>2026-09-30</repPdDate>${equity}${other}</formData>`;
  const screened = readNportValuations(xml, { equitiesOnly: true });
  assert.equal(screened.roster.originalHoldings, 2);
  assert.deepEqual(screened.roster.rows.map(({ cusip }) => cusip), ["037833100"]);
  assert.deepEqual(screened.excludedHoldings.map(({ assetCategory }) => assetCategory), ["OTHER"]);
  assert.throws(() => readNportValuations(xml.replace(' desc="Right"', ""), { equitiesOnly: true }), /Unclassified N-PORT holding/);
});

test("the public shadow registration can freeze on its exchange schedule", () => {
  const registration = JSON.parse(readFileSync(new URL(
    "../research/valuation/prospective-public-shadow-registration-2026q4.json", import.meta.url,
  ), "utf8"));
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync(new URL(
    "../research/valuation/prospective-calendar.json", import.meta.url,
  ), "utf8")));
  const quarter = prospectiveQuarter(calendar, "2026q4");
  const decision = Date.parse(quarter.decision.closeAt);
  const entry = Date.parse(quarter.entry.closeAt);

  assert.equal(isRegisteredPublicFreezeTime(quarter, registration, decision + 1), true);
  assert.equal(isRegisteredPublicFreezeTime(quarter, {
    ...registration, decisionClose: "2026-12-31T16:00:00-05:00", entryClose: "2027-01-04T16:00:00-05:00",
  }, decision + 1), true);
  assert.equal(isRegisteredPublicFreezeTime(quarter, registration, entry - 1), true);
  assert.equal(isRegisteredPublicFreezeTime(quarter, registration, decision), false);
  assert.equal(isRegisteredPublicFreezeTime(quarter, registration, entry), false);
  assert.equal(isRegisteredPublicFreezeTime(quarter, { ...registration, entryClose: quarter.decision.closeAt }, decision + 1), false);
  assert.equal(isRegisteredPublicFreezeTime(quarter, { ...registration, registeredAt: quarter.decision.closeAt }, decision + 1), false);
  assert.match(publicEqualWeightPolicy(quarter.decision.closeAt), /^[a-f0-9]{64}$/);
  assert.throws(() => publicEqualWeightPolicy("2026-11-30T21:00:00Z"), /before formation/);
  assert.match(publicIncumbentRankingPolicy(quarter.decision.closeAt).registrationSha256, /^[a-f0-9]{64}$/);
  assert.throws(() => publicIncumbentRankingPolicy("2026-11-30T21:00:00Z"), /before formation/);
  assert.match(publicActualCoveragePolicy(quarter.decision.closeAt).registrationSha256, /^[a-f0-9]{64}$/);
  assert.throws(() => publicActualCoveragePolicy("2026-11-30T21:00:00Z"), /before formation/);
  assert.match(publicRankWeightPolicy(quarter.decision.closeAt).registrationSha256, /^[a-f0-9]{64}$/);
  assert.throws(() => publicRankWeightPolicy("2026-11-30T21:00:00Z"), /before formation/);
});

test("public closing marks require their pinned listing directory when registered", (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-public-close-listings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const payload = JSON.stringify({ fields: ["cik", "name", "ticker", "exchange"], data: [[1234, "Fixture", "SHARE", "Nasdaq"]] });
  const source = "https://www.sec.gov/files/company_tickers_exchange.json";
  const close = "2026-11-27T18:00:00Z";
  const listing = { ticker: "SHARE", exchange: "NASDAQ", cik: "0000001234" };
  const pin = (observedAt: string) => {
    const bytes = encode({ source, observedAt, payload, sha256: sha256(payload) });
    writeFileSync(join(root, publicCloseListingFile), bytes);
    return sha256(bytes);
  };

  assert.throws(() => readPublicCloseListingCheck(root, close, undefined, true), /requires pinned/);
  assert.equal(readPublicCloseListingCheck(root, close, undefined, false)(listing), true);
  const digest = pin("2026-11-27T18:04:00Z");
  const confirm = readPublicCloseListingCheck(root, close, digest, true);
  assert.equal(confirm(listing), true);
  assert.equal(Boolean(confirm({ ...listing, cik: "0000000123" })), false);
  const earlierDigest = pin("2026-11-27T17:59:00Z");
  assert.throws(() => readPublicCloseListingCheck(root, close, digest, true), /differs from its quote receipt/);
  assert.throws(() => readPublicCloseListingCheck(root, close, earlierDigest, true), /Invalid SEC listing evidence/);
  assert.throws(() => readPublicCloseListingCheck(root, close, pin(new Date(Date.now() + 60_000).toISOString()), true), /in the future/);
});

test("an interrupted public identity batch can retry with fresh files without replacing archived evidence", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-public-identity-sources-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cutoff = "2026-12-31T21:00:00Z";
  let now = Date.parse(cutoff) - 60_000;
  t.mock.method(Date, "now", () => now);
  const requests = ["listings.json", "prior.gz", "current.gz"].map((file) => ({ file, url: `https://example.test/${file}` }));
  writeFileSync(join(root, "listings.json"), "left by the old interrupted writer");

  await assert.rejects(captureIdentitySources(root, cutoff, requests, async ({ file }) => {
    if (file === "current.gz") throw new Error("temporary source outage");
    return Buffer.from("incomplete batch");
  }), /temporary source outage/);
  assert.deepEqual(readdirSync(root), ["listings.json"]);
  const published = await captureIdentitySources(root, cutoff, requests, async ({ file }) => Buffer.from(`fresh ${file}`));
  assert.equal(identitySourceDirectory(root), published);
  assert.equal(readFileSync(join(root, "listings.json"), "utf8"), "left by the old interrupted writer");
  const receipt = JSON.parse(readFileSync(join(published, identitySourceReceipt), "utf8"));
  for (const { file, url } of requests) {
    const bytes = readFileSync(join(published, file));
    assert.equal(bytes.toString("utf8"), `fresh ${file}`);
    assert.deepEqual(receipt.sources[file], { source: url, sha256: sha256(bytes) });
  }
  now = Date.parse(cutoff);
  const noDownload = async (): Promise<Buffer> => { throw new Error("Unexpected replacement download"); };
  assert.equal(await captureIdentitySources(root, cutoff, requests, noDownload), published);

  const legacy = join(root, "legacy");
  mkdirSync(legacy);
  writeFileSync(join(legacy, identitySourceReceipt), encode(receipt));
  assert.equal(await captureIdentitySources(legacy, cutoff, requests, noDownload), legacy);
  await assert.rejects(captureIdentitySources(join(root, "missing"), cutoff, requests, noDownload), /must precede/);
});

test("a complete same-session preparation can replace a missing near-close batch and stays pinned on retry", (t) => {
  const archive = mkdtempSync(join(tmpdir(), "amber-public-preparation-"));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  const decision = { date: "2026-12-31", closeAt: "2026-12-31T21:00:00.000Z" };
  const close = Date.parse(decision.closeAt);
  const make = (basis: "regular" | "early-backup", observedAt: string) => {
    const root = publicPreparationDirectory(archive, basis);
    mkdirSync(root, { recursive: true });
    const write = (name: string, value: unknown) => {
      const payload = encode(value);
      writeFileSync(join(root, name), payload);
      return sha256(payload);
    };
    const identity = write("identity-intake.json", { observedAt, decisionClose: decision.closeAt,
      sourceDeliverySha256: write(identitySourceReceipt, { observedAt, sources: {} }),
      ledgerSha256: write("equity-ledger.json", ["frozen-identity"]) });
    write("catalog-intake.json", { intakeSha256: identity, outputLedgerSha256: write("cat-ledger.json", ["verified-catalog"]) });
    return root;
  };

  assert.equal(selectPublicPreparation(archive, decision, close + 1), null);
  const backup = make("early-backup", "2026-12-30T14:00:00.000Z");
  assert.throws(() => selectPublicPreparation(archive, decision, close + 1), /formation session/);
  make("early-backup", "2026-12-31T14:00:00.000Z");
  assert.throws(() => selectPublicPreparation(archive, decision, close), /after the formation close/);
  const chosen = selectPublicPreparation(archive, decision, close + 1);
  assert.ok(chosen);
  assert.equal(chosen.root, backup);
  assert.equal(chosen.selection.basis, "early-backup");

  const regular = make("regular", "2026-12-31T19:00:00.000Z");
  assert.equal(selectPublicPreparation(archive, decision, close + 1)?.root, regular);
  retainPublicPreparation(chosen);
  assert.deepEqual(selectPublicPreparation(archive, decision, close + 5_000), chosen);
  writeFileSync(join(backup, "cat-ledger.json"), "altered archive");
  assert.throws(() => selectPublicPreparation(archive, decision, close + 5_000), /strictly equal/);
});

test("the quarterly review waits for entry evidence time and leaves an archived review alone", (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-public-quarterly-review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "prospective-public-live-2026q4"));
  const calendarBytes = readFileSync(new URL("../research/valuation/prospective-calendar.json", import.meta.url));
  const schedule = { calendar: readProspectiveCalendar(JSON.parse(calendarBytes.toString("utf8"))),
    calendarBytes, calendarSha256: "test-calendar" };
  const before = publicShadowQuarterlyReviewPlan(root, schedule, Date.parse("2027-01-07T21:00:00Z"));
  assert.equal(before.status, "waiting-for-quarterly-review");
  const due = publicShadowQuarterlyReviewPlan(root, schedule, Date.parse("2027-01-11T15:00:00Z"));
  assert.equal(due.status, "ready-for-quarterly-review");
  assert.equal(due.next?.reviewOpensAt, "2027-01-10T09:00:00.000Z");
  assert.equal(due.next?.reviewDueAt, "2027-01-15T21:00:00.000Z");
  assert.equal(due.next?.afterDeadline, false);
  mkdirSync(join(root, "public-shadow-quarterly-reviews"));
  writeFileSync(due.next!.path, "{}");
  assert.equal(publicShadowQuarterlyReviewPlan(root, schedule, Date.parse("2027-01-16T21:00:00Z")).status,
    "waiting-for-quarterly-review");
});

test("late-available forecast evidence revises the quarterly review and retains the first report", (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-public-review-revision-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, "prospective-public-live-2026q4");
  mkdirSync(archive);
  const calendarBytes = readFileSync(new URL("../research/valuation/prospective-calendar.json", import.meta.url));
  const schedule = { calendar: readProspectiveCalendar(JSON.parse(calendarBytes.toString("utf8"))),
    calendarBytes, calendarSha256: sha256(calendarBytes) };
  const now = Date.parse("2027-01-11T15:00:00Z");
  const origin = runPublicShadowQuarterlyReview(root, schedule, now, false);
  assert.equal(origin.status, "quarterly-review-archived");
  assert.ok("path" in origin);
  const initial = readFileSync(origin.path);
  assert.equal(JSON.parse(initial.toString()).formations[0].status, "missing-freeze");

  const quarter = prospectiveQuarter(schedule.calendar, "2026q4");
  const folder = join(archive, "decision", "steps", "forecast");
  mkdirSync(folder, { recursive: true });
  const reference = { fairValue: 50, fairValueUpsidePct: 5, irrPct: 8, shareholderIrrPct: 6, rankShareholderIrrPct: 6,
    route: "operating", lens: "fcf", withholding: null, assumptions: { growth: 2 }, annualForecasts: [],
    publishedReturnBasis: "operating enterprise IRR", publishedReturnField: "irrPct" } as const;
  const shadowRegistrationSha256 = sha256(readFileSync(new URL(
    "../research/valuation/prospective-public-shadow-registration-2026q4.json", import.meta.url,
  )));
  const policy = publicProfitabilityPolicy(quarter.decision)!;
  const sourceRoot = join(archive, "decision");
  const writeSource = (name: string, value: unknown) => {
    const bytes = Buffer.from(encode(value));
    writeFileSync(join(sourceRoot, name), bytes);
    return sha256(bytes);
  };
  const catalogHash = writeSource("cat-ledger.json", [
    { securityId: "test-security", cik: "0000000001", size: "mid", disposition: "operating-history-candidate" },
    { securityId: "missing", cik: null, size: "small", disposition: "unresolved-identity" },
  ]);
  const catalogReceipt = writeSource("catalog-intake.json", { outputLedgerSha256: catalogHash });
  const financialHash = writeSource("financial-ledger.json", [
    { securityId: "test-security", cik: "0000000001", size: "mid", evidence: { status: "operating-financial-inputs-available", inputs: {} } },
  ]);
  const financialReceipt = writeSource("financial-report.json", { decision: quarter.decision,
    catalogReceiptSha256: catalogReceipt, outputLedgerSha256: financialHash });
  const freeze = { entry: quarter.entry, frozenAt: "2027-01-01T01:00:00.000Z", shadowRegistrationSha256,
    receiptSha256: { [profitabilityRegistration]: policy.sha256, "financial-report.json": financialReceipt },
    engineSha256: { checkout: "1".repeat(64), incumbent: "2".repeat(64), legacy: "3".repeat(64) } };
  const rows = [{
    securityId: "test-security", issuerId: "0000000001", ticker: "TEST", size: "mid", quote: { status: "fresh" },
    latestPeriodEnd: "2026-09-30", fundamentalAnchor: { fiscalPeriod: "Q3", shares: null },
    controls: { returnPct: 5 }, profitabilityBasis: { status: "missing-profitability-facts" },
    legacy: reference, incumbent: reference, checkout: { ...reference, fairValue: 47, assumptions: { growth: 1 } },
  }] as const;
  const profitabilityFormation = publicProfitabilityFormation(rows, quarter.decision, policy.minimum);
  const pairedRankingsByGroup = Object.fromEntries(["combined", "large", "mid", "small"].map((group) => {
    const members = group === "combined" || group === "mid" ? rows : [];
    return [group, { irr: selectTopFifth(members.map(({ issuerId, securityId, checkout }) =>
      ({ issuerId, securityId, score: checkout.rankShareholderIrrPct })), 50),
    cashYield: selectTopFifth(members.map(({ issuerId, securityId, controls }) =>
      ({ issuerId, securityId, score: controls.returnPct })), 50) }];
  }));
  const ledger = Buffer.from(encode({ freeze, rows, profitabilityFormation, pairedRankingsByGroup }));
  writeFileSync(join(folder, "decision-forecast-ledger.json"), ledger);
  writeFileSync(join(folder, "decision-forecast-intake.json"), encode({ ...freeze, decision: quarter.decision, forecastLedgerSha256: sha256(ledger) }));

  const revised = runPublicShadowQuarterlyReview(root, schedule, now + 86_400_000, false);
  assert.equal(revised.status, "quarterly-review-revised");
  assert.ok("path" in revised);
  const report = JSON.parse(readFileSync(revised.path, "utf8"));
  assert.equal(report.supersedes, sha256(initial));
  assert.deepEqual(readFileSync(origin.path), initial);
  const { drift, formationCoverage, profitabilityCoverage, profitabilityPortfolios } = report.formations[0];
  assert.equal(formationCoverage.screenedRoster.securities, 2);
  assert.equal(formationCoverage.screenedRoster.securitiesWithoutIssuer, 1);
  assert.equal(formationCoverage.marketCapRankings.combined.eligibleIssuers, 1);
  assert.equal(formationCoverage.marketCapRankings.combined.status, "below-minimum");
  assert.equal(profitabilityCoverage.mid.eligibleIssuers, 1);
  assert.equal(profitabilityCoverage.mid.pairedIssuers, 0);
  assert.equal(profitabilityPortfolios, 0);
  assert.deepEqual(drift.quote, { fresh: 1 });
  assert.deepEqual(drift.statementFreshness, { "125-days-or-less": 1 });
  assert.deepEqual(drift.shareReconciliation, { "share-basis-unreconciled": 1 });
  assert.equal(drift.modelInputAndOutputChanges.assumptions, 1);
  assert.equal(drift.largestFairValueMovements[0].afterMinusBeforeFairValuePerShare, -3);
  const followUp = runPublicShadowQuarterlyReview(root, schedule, now + 2 * 86_400_000, false);
  assert.equal(followUp.status, "quarterly-review-current");
});

test("rank weighting preserves neutral budgets, small strata, and tied selection weights", () => {
  const rows = Array.from({ length: 13 }, (_, index) => ({ securityId: String(index), issuerId: `issuer-${index}`,
    size: "mid" as const, datedSic: index < 10 ? 3000 : 5000,
    checkout: { route: "operating", rankShareholderIrrPct: index === 8 ? 7 : index },
    controls: { returnPct: index },
  }));
  const { irr } = publicNeutralRankings(rows, 2, 5);
  const primary = selectTopFifth(rows.map(({ securityId, issuerId, checkout }) =>
    ({ securityId, issuerId, score: checkout.rankShareholderIrrPct })), 2);
  const ranked = publicRankWeightedPortfolios({ "neutral-mid-shareholder-irr": irr, "mid-shareholder-irr": primary,
    "mid-eligible-equal-weight": primary }, rows, { minimumGroup: 5, neutralGroups: ["neutral-mid"] });
  assert.equal(ranked["mid-eligible-equal-weight"], undefined);
  assert.deepEqual(ranked["mid-shareholder-irr"].intended.map(({ securityId }) => securityId),
    primary.intended.map(({ securityId }) => securityId));
  const neutral = ranked["neutral-mid-shareholder-irr"].intended;
  assert.deepEqual(neutral.map(({ securityId }) => securityId), irr.intended.map(({ securityId }) => securityId));
  assert.deepEqual(neutral.slice(-3), irr.intended.slice(-3));
  const [winner, boundaryA, boundaryB] = neutral;
  assert.equal(boundaryA.weight, boundaryB.weight);
  assert.ok(Math.abs(winner.weight / boundaryA.weight - 4) < 1e-9);
  assert.ok(Math.abs(winner.weight + boundaryA.weight + boundaryB.weight - 10 / 13) < 1e-9);
});

test("actual-coverage rankings form separately and count listed classes by issuer for the floor", () => {
  const rows = [
    { securityId: "a", issuerId: "one", size: "mid" as const, checkout: 4, incumbent: null, cashYield: null },
    { securityId: "b", issuerId: "one", size: "mid" as const, checkout: null, incumbent: 7, cashYield: 2 },
    { securityId: "c", issuerId: "two", size: "mid" as const, checkout: 3, incumbent: null, cashYield: 5 },
    { securityId: "d", issuerId: "three", size: "small" as const, checkout: null, incumbent: 10, cashYield: 9 },
    { securityId: "e", issuerId: "one", size: "mid" as const, checkout: null, incumbent: 6, cashYield: 4 },
  ].map(({ checkout, incumbent, cashYield, ...identity }) => ({ ...identity, checkout: { rankShareholderIrrPct: checkout },
    incumbent: { rankShareholderIrrPct: incumbent }, controls: { returnPct: cashYield } }));
  const rules = { groups: ["combined", "mid", "small"], minimumIssuers: 2 };
  const ranked = publicActualCoverageRankings(rows, rules);
  assert.deepEqual(ranked.combined.checkout.intended, [{ securityId: "a", weight: 1 }]);
  assert.deepEqual(ranked.combined.incumbent.intended, [{ securityId: "d", weight: 1 }]);
  assert.deepEqual(ranked.combined.cashYield.intended, [{ securityId: "d", weight: 1 }]);
  assert.equal(ranked.mid.incumbent.eligible.length, 2);
  assert.equal(ranked.mid.incumbent.issuerCount, 1);
  assert.deepEqual(ranked.mid.incumbent.intended, []);
  assert.deepEqual(ranked.mid.cashYield.intended, [{ securityId: "c", weight: 1 }]);
  assert.deepEqual(ranked.small.cashYield.intended, []);
  const empty = selectTopFifth([]);
  const pairs = Object.fromEntries(rules.groups.map((group) => [group, { irr: empty, cashYield: empty }]));
  assert.throws(() => publicShadowPortfolios(pairs, rules.groups, undefined, undefined, { rows, rules, rankings: {
    ...ranked, combined: { ...ranked.combined, checkout: { ...ranked.combined.checkout, intended: [] } },
  } }), /must reproduce/);
});

test("the incumbent comparison reranks the common roster and uses the checkout exposure for both orders", () => {
  const rows = Array.from({ length: 8 }, (_, index) => ({
    securityId: String(index), issuerId: `issuer-${index}`, size: "mid" as const, datedSic: index < 6 ? 3000 : 5000,
    checkout: { route: "operating" as const, rankShareholderIrrPct: index },
    incumbent: { rankShareholderIrrPct: index === 5 ? null : -index }, controls: { returnPct: index },
  }));
  const scores = rows.map(({ securityId, issuerId, checkout }) => ({ securityId, issuerId, score: checkout.rankShareholderIrrPct }));
  const pairs = {
    combined: { irr: selectTopFifth(scores, 2), cashYield: selectTopFifth(scores, 2) },
    "neutral-combined": publicNeutralRankings(rows, 2, 5),
  };
  const rules = { minimumIssuers: 2, minimumGroup: 5, neutralGroups: ["neutral-combined"] };
  const comparisons = publicIncumbentComparisons(pairs, rows, rules);
  const [checkout, incumbent] = [comparisons.combined.checkout, comparisons.combined.incumbent];
  assert.deepEqual(checkout.eligible.map(({ securityId }) => securityId).sort(), ["0", "1", "2", "3", "4", "6", "7"]);
  assert.deepEqual(incumbent.eligible.map(({ securityId }) => securityId).sort(), ["0", "1", "2", "3", "4", "6", "7"]);
  assert.deepEqual(checkout.intended.map(({ securityId }) => securityId), ["7", "6"]);
  assert.deepEqual(incumbent.intended.map(({ securityId }) => securityId), ["0", "1"]);
  const smallGroup = ["6", "7"].map((securityId) => ({ securityId, weight: 1 / 7 }));
  assert.deepEqual(comparisons["neutral-combined"].checkout.intended, [{ securityId: "4", weight: 5 / 7 }, ...smallGroup]);
  assert.deepEqual(comparisons["neutral-combined"].incumbent.intended, [{ securityId: "0", weight: 5 / 7 }, ...smallGroup]);
  const belowFloor = publicIncumbentComparisons(pairs, rows, { ...rules, minimumIssuers: 8 });
  assert.equal(belowFloor.combined.incumbent.issuerCount, 7);
  assert.deepEqual(belowFloor.combined.incumbent.intended, []);
  assert.deepEqual(belowFloor["neutral-combined"].checkout.intended, []);
  const equal = publicEqualWeightControls(pairs);
  assert.throws(() => publicShadowPortfolios(pairs, Object.keys(pairs), equal, { rows, rules, comparisons: {
    ...comparisons, combined: { checkout, incumbent: { ...incumbent, intended: [] } },
  } }), /original forecasts/);
});

test("the equal-weight control uses the matched eligible classes and observes the formation floor", () => {
  const scores = ["b", "a", "c"].map((securityId, index) => ({ securityId, issuerId: "issuer-" + (index < 2 ? 1 : 2), score: index + 1 }));
  const cashScores = scores.map((row) => ({ ...row, score: -row.score }));
  const pairs = {
    combined: { irr: selectTopFifth(scores, 2), cashYield: selectTopFifth(cashScores, 2) },
    small: { irr: selectTopFifth(scores, 3), cashYield: selectTopFifth(cashScores, 3) },
  };
  const equal = publicEqualWeightControls(pairs);
  assert.deepEqual(equal.combined.intended, ["a", "b", "c"].map((securityId) => ({ securityId, weight: 1 / 3 })));
  assert.equal(equal.combined.issuerCount, 2);
  assert.deepEqual(equal.small.intended, []);
  assert.throws(() => publicShadowPortfolios(pairs, ["combined", "small"], {
    ...equal, combined: { ...equal.combined, intended: equal.combined.intended.slice(1) },
  }), /original eligible classes/);
  assert.throws(() => publicEqualWeightControls({
    combined: { ...pairs.combined, cashYield: selectTopFifth(cashScores.slice(1), 2) },
  }), /same eligible security classes and issuers/);
});
