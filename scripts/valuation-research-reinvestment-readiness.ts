import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";

type Annual = { start: string; periodEnd: string; accession: string; revenue: number; operatingIncome: number | null; capex: number;
  bookCapital: number | null;
  accounting: { depreciationAndAmortization: { value: number } | null } };
type Books = { summary: { decisionAt: string; eligibleIssuers: number };
  rows: { issuerId: string; securityIds: string[]; consecutive: boolean; coherent: boolean; capitalChangeUsable: boolean;
    depreciation: boolean; reviews: (Annual | null)[] }[] };
type CashLine = { report: number; line: number; tag: string; amount: number };
type CashPeriod = { periodEnd: string; accession: string; status: string; reconciled?: boolean; completeComponents?: boolean;
  componentCashEffect?: number | null; aggregateCashEffect?: number | null; reportedCapex?: number | null; totalLine?: number;
  unclassifiedTags?: string[]; values?: CashLine[] };
type Statements = { formation: string; histories: { issuerId: string; capexCovered: boolean; identified: boolean; reconciled: boolean;
  completeComponents: boolean; acquisitionCovered: boolean; periods: CashPeriod[] }[] };
type Scope = { formation: string; cases: { issuerId: string; catalogSegmentsAvailable: boolean; scopeReview: boolean;
  completions: { accession: string; afterLatestPeriod: boolean }[]; reportingReview: { accession: string }[] }[] };
type FilingBridge = { formation: string; issuerId: string; cashBridge: string };
type SourceEvent = { issuerId: string; accession: string; acceptedAt: string; completedOn: string; transactionValueMillions: number };
type FormationRow = { issuerId: string; securityIds: string[]; evidence: { annualCore: boolean; statementTotals: boolean;
  capex: boolean; depreciation: boolean; workingCapital: boolean; usableBookChange: boolean; reportedAcquisitionHistory: boolean;
  catalogSegments: boolean; detectedBusinessEvent: boolean; reportingReview: boolean; partialScopeBridge: boolean };
  reasons: string[]; status: "eligible-inputs" | "withheld-inputs";
  sourceEvents: { accession: string; completedOn: string; percentOfAnnualSales: number }[];
  bookRouteLimits: string[];
  observedFlowSensitivity: ReturnType<typeof observedFlowSensitivity> };
type Frozen = { schemaVersion: number; recordedAt: string; sourceSha256: Record<string, string>;
  detail: { sha256: string; bytes: number }; formations: { formation: string; eligibleInputs: number }[] };
type Pair = { issuerId: string; securityId: string; year: 1 | 3 | 5; target: { acceptedAt: string };
  loss: { cash: object | null }; states: null | Record<string, { state: string; marker: null | { filing: { acceptedAt: string } } }> };

const store = ".valuation-backtest/snapshots/objects";
const research = "research/valuation";
const floor = 30;
const million = 1e6;
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;

function object(digest: string) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(store, digest));
  assert.equal(sha256(bytes), digest, `Corrupt archived research object ${digest}.`);
  return bytes;
}

function preserveDetail(value: unknown) {
  const bytes = gzipSync(JSON.stringify(value) + "\n");
  const digest = sha256(bytes);
  const path = join(store, digest);
  if (existsSync(path)) object(digest);
  else writeFileSync(path, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}

function observedFlowSensitivity(annuals: (Annual | null)[], periods: CashPeriod[]) {
  if (annuals.length !== 3 || periods.length !== 3 || annuals.some((annual) => !annual)) return null;
  const bands = annuals.slice(1).map((annual, index) => {
    const statement = periods[index + 1];
    assert.equal(annual!.periodEnd, statement.periodEnd);
    assert.equal(annual!.accession, statement.accession);
    const depreciation = annual!.accounting.depreciationAndAmortization?.value;
    if (!statement.reconciled || statement.aggregateCashEffect != null || statement.componentCashEffect == null ||
        statement.reportedCapex == null || statement.totalLine == null || depreciation == null || depreciation < 0) return null;
    const unclassified = new Set(statement.unclassifiedTags ?? []);
    const uncertain = (statement.values ?? []).filter((line) => line.line < statement.totalLine! && unclassified.has(line.tag));
    const minimumCashEffect = uncertain.reduce((sum, { amount }) => sum + Math.min(amount, 0) / million, statement.componentCashEffect);
    const maximumCashEffect = uncertain.reduce((sum, { amount }) => sum + Math.max(amount, 0) / million, statement.componentCashEffect);
    assert.equal(annual!.capex, statement.reportedCapex);
    const netCapex = statement.reportedCapex - depreciation;
    return { periodEnd: annual!.periodEnd, netCapex, minimumInvested: netCapex - maximumCashEffect,
      maximumInvested: netCapex - minimumCashEffect, unidentifiedLines: uncertain.map(({ report, line, tag, amount }) =>
        ({ report, line, tag, cashEffectMillions: amount / million })) };
  });
  if (bands.some((x) => !x)) return null;
  const intervals = bands as NonNullable<typeof bands[number]>[];
  const minimum = intervals.reduce((sum, { minimumInvested }) => sum + minimumInvested, 0);
  const maximum = intervals.reduce((sum, { maximumInvested }) => sum + maximumInvested, 0);
  assert.ok(minimum <= maximum);
  const first = annuals[0]!;
  const last = annuals[2]!;
  if (first.operatingIncome == null || last.operatingIncome == null) return null;
  const nopatChange = (last.operatingIncome - first.operatingIncome) * 0.75;
  const investmentThreshold = first.revenue * 0.01;
  const conditionalRatio = nopatChange > 0 && minimum > investmentThreshold ?
    { lower: nopatChange / maximum, upper: nopatChange / minimum } : null;
  return { intervals, minimum, maximum, nopatChange, investmentThreshold, conditionalRatio };
}

function bookRouteLimits(annuals: (Annual | null)[]) {
  assert.ok(annuals.length === 3 && annuals.every((annual) => annual && annual.operatingIncome != null));
  const opening = annuals[0]!;
  const ending = annuals[2]!;
  const hasBookHistory = annuals.every((annual) => annual!.bookCapital != null);
  const positiveBookHistory = hasBookHistory && annuals.every((annual) => annual!.bookCapital! > 0);
  const limits = [];
  if (!hasBookHistory) limits.push("absent-period-book-capital");
  else if (!positiveBookHistory) limits.push("nonpositive-period-book-capital");
  else if (ending.bookCapital! - opening.bookCapital! <= 0.01 * opening.revenue) limits.push("book-change-below-threshold");
  if (ending.operatingIncome! <= opening.operatingIncome!) limits.push("nonpositive-operating-income-change");
  return limits;
}

function freeze() {
  const files = ["reinvestment-input-receipt.json", "cash-statement-input-receipt.json", "scope-event-receipt.json",
    "scope-bridge-cases.json", "reinvestment-source-events.json"];
  const fileBytes = files.map((name) => readFileSync(join(research, name)));
  const [earlierBytes, cashBytes, eventBytes, bridgeBytes, sourceBytes] = fileBytes;
  const earlier = parse<{ detail: { sha256: string } }>(earlierBytes);
  const cash = parse<{ inputReceiptSha256: string; detail: { sha256: string } }>(cashBytes);
  const events = parse<{ inputReceiptSha256: string; statementReceiptSha256: string; detail: { sha256: string } }>(eventBytes);
  const bridges = parse<{ scopeEventReceiptSha256: string; cases: FilingBridge[] }>(bridgeBytes);
  const verifiedEvents = Map.groupBy(parse<{ cases: SourceEvent[] }>(sourceBytes).cases, ({ issuerId }) => issuerId);
  assert.equal(cash.inputReceiptSha256, sha256(earlierBytes));
  assert.equal(events.inputReceiptSha256, sha256(earlierBytes));
  assert.equal(events.statementReceiptSha256, sha256(cashBytes));
  assert.equal(bridges.scopeEventReceiptSha256, sha256(eventBytes));
  const inputs = parse<Books[]>(gunzipSync(object(earlier.detail.sha256)));
  const statements = parse<Statements[]>(gunzipSync(object(cash.detail.sha256)));
  const scopes = parse<Scope[]>(gunzipSync(object(events.detail.sha256)));
  const bridged = new Map(bridges.cases.map((row) => [`${row.formation}/${row.issuerId}`, row]));
  const cohorts = inputs.map(({ summary, rows }, i) => {
    const formation = summary.decisionAt.slice(0, 10);
    assert.equal(statements[i].formation, formation);
    assert.equal(scopes[i].formation, formation);
    const finance = new Map(statements[i].histories.map((item) => [item.issuerId, item]));
    const disclosure = new Map(scopes[i].cases.map((item) => [item.issuerId, item]));
    const cases: FormationRow[] = rows.map((row) => {
      const statement = finance.get(row.issuerId);
      const scope = disclosure.get(row.issuerId);
      const bridge = bridged.get(`${formation}/${row.issuerId}`);
      assert.equal(!!statement && !!scope, row.coherent);
      const limits = row.coherent ? bookRouteLimits(row.reviews) : [];
      assert.equal(row.capitalChangeUsable, row.coherent && limits.length === 0);
      const sourceEvents = (verifiedEvents.get(row.issuerId) ?? []).flatMap((event) => {
        if (Date.parse(event.acceptedAt) >= Date.parse(summary.decisionAt)) return [];
        const year = row.reviews.find((annual) => annual && annual.start <= event.completedOn && event.completedOn <= annual.periodEnd);
        if (!year || year.revenue <= 0 || event.transactionValueMillions < 0.05 * year.revenue) return [];
        return [{ accession: event.accession, completedOn: event.completedOn,
          percentOfAnnualSales: 100 * event.transactionValueMillions / year.revenue }];
      });
      const evidence = {
        annualCore: row.coherent, statementTotals: !!statement?.reconciled, capex: !!statement?.capexCovered,
        depreciation: row.depreciation, workingCapital: !!statement?.completeComponents,
        usableBookChange: row.capitalChangeUsable, reportedAcquisitionHistory: !!statement?.acquisitionCovered,
        catalogSegments: !!scope?.catalogSegmentsAvailable, detectedBusinessEvent: !!scope?.scopeReview || sourceEvents.length > 0,
        reportingReview: !!scope?.reportingReview.length, partialScopeBridge: !!bridge,
      };
      const reasons = [
        ...(!row.consecutive ? ["missing-consecutive-fiscal-periods"] : !row.coherent ? ["unreconciled-annual-operating-context"] : []),
        ...(!evidence.statementTotals ? ["operating-cash-statement-unreconciled"] : []),
        ...(!evidence.capex ? ["cash-capex-unreconciled"] : []),
        ...(!evidence.depreciation ? ["depreciation-amortization-unreconciled"] : []),
        ...(!evidence.workingCapital ? ["working-capital-components-unresolved"] : []),
        ...(!evidence.usableBookChange ? ["incremental-book-capital-unsupported"] : []),
        ...(!evidence.reportedAcquisitionHistory ? ["complete-historical-acquisition-cash-unavailable"] : []),
        ...(!evidence.catalogSegments ? ["catalog-scope-screen-incomplete"] : []),
        ...(evidence.detectedBusinessEvent ? [bridge ? "business-scope-cash-bridge-partial" : "business-scope-review-open"] : []),
        ...(evidence.reportingReview ? ["amendment-or-nonreliance-review-open"] : []),
      ];
      return { issuerId: row.issuerId, securityIds: row.securityIds, evidence, sourceEvents, bookRouteLimits: limits,
        status: reasons.length ? "withheld-inputs" : "eligible-inputs",
        reasons, observedFlowSensitivity: row.coherent && statement ? observedFlowSensitivity(row.reviews, statement.periods) : null };
    });
    assert.equal(new Set(cases.map(({ issuerId }) => issuerId)).size, summary.eligibleIssuers);
    return { formation, decisionAt: summary.decisionAt, cases };
  });
  return { schemaVersion: 1, recordedAt: new Date().toISOString(), mode: "formation-reinvestment-evidence-ledger",
    policy: {
      population: "Positive-cash-flow operating histories kept by the frozen filing input audit. The decision ledger is built without the archived future scores or accounting-comparative report.",
      readiness: "Keep the original formation controls and route. A full reinvestment input row requires coherent consecutive annuals, cash statement totals, filed capex and D&A, a reconciled working-capital bridge, usable incremental book-capital evidence for the proposed book route, and reviewed material acquisitions and reporting continuity. Known event and amendment signals remain pending when only partial exhibits or metadata are available.",
      flowSensitivity: "On two consecutive years of reconciled disaggregated statements, start with reported capex less D&A and subtract known working-capital cash effects. Let each remaining displayed uncertain line enter either the working-capital subtotal or its complement. This range describes presentation classification and makes no inference about netting within lines or excluded acquisitions. The ratio divides the two-year change in NOPAT at the incumbent 25% rate by this estimated cumulative net investment. It is available only when NOPAT rises and the lower investment endpoint exceeds 1% of opening annual sales, the threshold used by the earlier book-capital feasibility check. It is an input sensitivity with the same unresolved fiscal and scope limits.",
    }, sourceSha256: Object.fromEntries(files.map((file, i) => [file, sha256(fileBytes[i])])),
    scriptSha256: sha256(readFileSync(new URL(import.meta.url))), detail: preserveDetail(cohorts),
    formations: cohorts.map(({ formation, cases }) => ({ formation, issuers: cases.length,
      eligibleInputs: cases.filter(({ status }) => status === "eligible-inputs").length,
      typedWithholding: Object.fromEntries([...Map.groupBy(cases.flatMap(({ reasons }) => reasons), (reason) => reason)]
        .map(([reason, rows]) => [reason, rows.length])),
      conditionalFlowIntervals: cases.filter(({ observedFlowSensitivity }) => observedFlowSensitivity).length,
      positiveFlowRatioRange: cases.filter(({ observedFlowSensitivity }) => observedFlowSensitivity?.conditionalRatio).length })) };
}

const count = (rows: FormationRow[], check: (row: FormationRow) => boolean) => rows.filter(check).length;

function coverage(path: string) {
  const decision = readFileSync(path);
  const frozen = parse<Frozen>(decision);
  const reviewBytes = readFileSync(join(research, "accounting-transition-screen.json"));
  const baselineBytes = readFileSync(join(research, "formation-floor-receipt.json"));
  const review = parse<{ formationFloorSha256: string; formationInputsSha256: string; detail: { sha256: string } }>(reviewBytes);
  assert.equal(review.formationFloorSha256, sha256(baselineBytes));
  assert.equal(review.formationInputsSha256, frozen.sourceSha256["reinvestment-input-receipt.json"]);
  const { formations } = parse<{ formations: { formation: string; scoreSha256: string; cashFlowPerShare: { distinctIssuers: number } }[] }>(baselineBytes);
  const cohorts = parse<{ formation: string; decisionAt: string; cases: FormationRow[] }[]>(gunzipSync(object(frozen.detail.sha256)));
  const existing = parse<{ formation: string; scoreSha256: string; cases: Pair[] }[]>(gunzipSync(object(review.detail.sha256)));
  const matchedDetails: { issuerId: string; targetAcceptedAt: string; standardsToReview: string[] }[][] = [];
  const formationsSummary = cohorts.map(({ formation, decisionAt, cases }, i) => {
    const compared = existing[i];
    assert.equal(formation, compared.formation);
    assert.equal(formation, formations[i].formation);
    assert.equal(compared.scoreSha256, formations[i].scoreSha256);
    const byIssuer = new Map(compared.cases.filter(({ year, loss }) => year === 5 && loss.cash).map((item) => [item.issuerId, item]));
    assert.equal(byIssuer.size, formations[i].cashFlowPerShare.distinctIssuers);
    const details = cases.flatMap((row) => {
      const pair = byIssuer.get(row.issuerId);
      if (!pair) return [];
      assert.ok(row.securityIds.includes(pair.securityId));
      assert.ok(Date.parse(pair.target.acceptedAt) > Date.parse(decisionAt));
      const standardsToReview = Object.entries(pair.states ?? {}).filter(([standard, state]) =>
        standard !== "legacyTax201609" && state.state === "first-attested-by-target").map(([standard]) => standard);
      assert.ok(!("value" in pair.target));
      return [{ issuerId: row.issuerId, targetAcceptedAt: pair.target.acceptedAt, standardsToReview }];
    });
    const matchedIssuers = new Set(details.map(({ issuerId }) => issuerId));
    const matched = cases.filter(({ issuerId }) => matchedIssuers.has(issuerId));
    const fullySupported = count(matched, ({ status }) => status === "eligible-inputs");
    const cashScope = matched.filter(({ evidence }) => evidence.statementTotals && evidence.annualCore);
    const cashAndFixedAssets = cashScope.filter(({ evidence }) => evidence.capex && evidence.depreciation);
    matchedDetails.push(details);
    return { formation, baselineMatched: byIssuer.size, withinProposedInputCohort: matched.length,
      coherentAnnuals: count(matched, ({ evidence }) => evidence.annualCore), reconciledCashHistory: cashScope.length,
      cashAndFixedAssetHistory: cashAndFixedAssets.length,
      beforeWorkingCapitalOrScopeOnBookRoute: count(cashAndFixedAssets, ({ evidence }) => evidence.usableBookChange),
      bookRouteUpperBoundIfMissingCapitalRecovered: count(cashAndFixedAssets,
        ({ bookRouteLimits }) => bookRouteLimits.every((limit) => limit === "absent-period-book-capital")),
      bookRouteLimits: Object.fromEntries([...Map.groupBy(cashAndFixedAssets.flatMap(({ bookRouteLimits }) => bookRouteLimits), (name) => name)]
        .map(([name, rows]) => [name, rows.length])),
      withoutKnownScopeOrReportingFlags: count(cashScope, ({ evidence }) => evidence.catalogSegments && !evidence.detectedBusinessEvent && !evidence.reportingReview),
      comparableComponentFullBridge: count(matched, ({ evidence }) => evidence.workingCapital && evidence.capex && evidence.depreciation),
      positiveTwoYearFlowRatioRange: count(matched, ({ observedFlowSensitivity }) => !!observedFlowSensitivity?.conditionalRatio),
      fullySupported, floor, additionalRowsNeeded: Math.max(0, floor - fullySupported),
      earliestUnchangedPairedTargetAcceptance: details.map(({ targetAcceptedAt }) => targetAcceptedAt).sort()[0],
      latestUnchangedPairedTargetAcceptance: details.map(({ targetAcceptedAt }) => targetAcceptedAt).sort().at(-1),
      filingMarkerReviewCounts: Object.fromEntries([...Map.groupBy(details.flatMap(({ standardsToReview }) => standardsToReview), (name) => name)]
        .map(([name, rows]) => [name, rows.length])) };
  });
  const detail = formationsSummary.map((summary, index) => ({ ...summary, details: matchedDetails[index] }));
  const blocks = [formationsSummary.slice(0, 4), formationsSummary.slice(4)];
  const earlyEnd = blocks[0].map(({ latestUnchangedPairedTargetAcceptance }) => latestUnchangedPairedTargetAcceptance).sort().at(-1);
  const twoNonoverlappingAvailabilityBlocks = !!earlyEnd && earlyEnd < `${blocks[1][0].formation}T00:00:00.000Z`;
  return { schemaVersion: 1, mode: "matched-reinvestment-input-availability",
    formationLedgerSha256: sha256(decision), accountingReviewSha256: sha256(reviewBytes),
    evidence: "Paired availability only. The formation ledger is pinned before the already-used development outcomes are joined. A new marker by the target comes from a separate post-formation basis review. Marker counts identify review needs and do not modify forecast eligibility or apply automatic restatements.",
    formations: formationsSummary, detail: preserveDetail(detail),
    gates: { eightFormations: detail.length === 8, twoNonoverlappingAvailabilityBlocks,
      minimumFullySupportedDistinctIssuers: Math.min(...detail.map(({ fullySupported }) => fullySupported)),
      allEightReachThirty: detail.every(({ fullySupported }) => fullySupported >= floor) } };
}

const [mode, output, frozen] = process.argv.slice(2);
if (!output || existsSync(output) || (mode === "freeze" ? !!frozen : mode !== "coverage" || !frozen)) {
  throw new Error("Use valuation-research-reinvestment-readiness.ts freeze NEW_LEDGER or coverage NEW_RECEIPT FROZEN_LEDGER.");
}
const result = mode === "freeze" ? freeze() : coverage(frozen);
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
