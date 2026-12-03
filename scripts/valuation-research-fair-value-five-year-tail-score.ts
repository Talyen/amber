import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { scoreFutureFairValue, type FairValueObservation } from "./valuation-research-future-fair-value.ts";
import { comparablePrice, type Mark } from "./valuation-research-fair-value-window-score.ts";

type Source = { sha256: string };
type Window = { formationDate: string; terminalDate: string; terminalReportPeriod: string;
  forecastSha256: string; formationManifestSha256: string;
  sources: { formation: Source; terminal: [Source, Source]; officialTerminalClose?: Source } };
type Registration = { schemaVersion: number; historySha256: string; cohorts: { "2020q3": Window };
  actionEvidence: { receipt: string; receiptSha256: string; objectSha256: string; from: string; through: string };
};
type Estimates = (number | null)[][];
type Forecast = { role: string; formation: string; formationSha256: string; horizons: number[];
  roster: { securityId: string; issuerId: string; ticker: string; marketCap: number; formationClose: number }[];
  variants: { growthOffsetPp: number; marginOffsetPp: number; estimates: Estimates }[]; marketAnchoredEstimates: Estimates };
type Wealth = NonNullable<Parameters<typeof comparablePrice>[1]>;
type Marks = { schemaVersion: number; scope: string; formationDate: string; terminalDate: string; terminalReportPeriod: string;
  forecastSha256: string; registrationSha256: string; rows: Mark[] };
type Tail = { schemaVersion: number; scope: string; forecastSha256: string; registrationSha256: string;
  actionFromExclusive: string; through: string; rows: { securityId: string; flags: string[] }[] };
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const asFairValues = ([three, five, seven]: Estimates[number]) => ({ 3: three, 5: five, 7: seven });
const expectedForecast = "24dfcab0873a59da4af4e7de6ba490d9396d6b98308ea8e841a3efa5bf036ec5";
const expectedObject = "7de7f56c3db49a09b9aa0e6fac7e184d4b0ed6042a86c353f0bba5e4213aa959";

export function applyProvisionalTail(known: ReturnType<typeof comparablePrice>, flags: string[]) {
  if (known.price === null) return { price: null, reason: known.reason };
  if (flags.length) return { price: null, reason: "tail-action-lead" };
  return { price: known.price, reason: "provisional-no-tail-lead" };
}

function summarize(sample: FairValueObservation[]) {
  const result = scoreFutureFairValue(sample).find((row) => row.horizon === 5)!;
  const [coverage] = result.formations;
  if (!coverage) return { eligibleIssuers: 0, observedIssuers: 0, matchedIssuers: 0, observedCapShare: null,
    matchedCapShare: null, incumbentMaePp: null, flatPriceMaePp: null, anchoredMaePp: null };
  const observed = sample.filter((row) => row.observed[5] !== null);
  return { eligibleIssuers: coverage.eligible, observedIssuers: observed.length, matchedIssuers: coverage.paired,
    observedCapShare: observed.reduce((sum, row) => sum + row.marketCap, 0) / coverage.eligibleMarketCap,
    matchedCapShare: coverage.matchedMarketCap / coverage.eligibleMarketCap,
    incumbentMaePp: result.incumbentMaePp, flatPriceMaePp: result.unchangedPriceMaePp, anchoredMaePp: result.candidateMaePp };
}

export function readProvisionalFiveYear(forecastPath: string, evidencePath: string, marksPath: string, marksSha: string,
  sourceDirectory: string, archiveDirectory: string) {
  const research = new URL("../research/valuation/", import.meta.url);
  const registrationBytes = readFileSync(new URL("fair-value-five-year-tail-registration.json", research));
  const registration = JSON.parse(registrationBytes.toString("utf8")) as Registration;
  const window = registration.cohorts["2020q3"];
  assert.equal(registration.schemaVersion, 1);
  assert.equal(window.formationDate, "2020-09-30");
  assert.equal(window.terminalDate, "2025-09-30");
  assert.equal(window.terminalReportPeriod, "2025-09-30");
  assert.equal(window.forecastSha256, expectedForecast);
  assert.equal(registration.actionEvidence.objectSha256, expectedObject);
  assert.equal(registration.actionEvidence.from, "2020-06-30");
  assert.equal(registration.actionEvidence.through, "2025-06-30");
  assert.equal(sha256(readFileSync(new URL("history.json", research))), registration.historySha256, "Research custody inventory changed.");
  const forecastBytes = readFileSync(forecastPath);
  assert.equal(sha256(forecastBytes), expectedForecast);
  const forecast = JSON.parse(forecastBytes.toString("utf8")) as Forecast;
  assert.equal(forecast.role, "development-fair-value-forecast-freeze");
  assert.equal(forecast.formation.slice(0, 10), window.formationDate);
  assert.equal(forecast.formationSha256, window.formationManifestSha256);
  assert.deepEqual(forecast.horizons, [3, 5, 7]);
  assert.equal(forecast.marketAnchoredEstimates.length, forecast.roster.length);
  const receiptBytes = readFileSync(new URL(registration.actionEvidence.receipt, research));
  assert.equal(sha256(receiptBytes), registration.actionEvidence.receiptSha256);
  const receipt = JSON.parse(receiptBytes.toString("utf8")) as
    { decisionManifestSha256: string; archives: { evidence: { objectSha256: string; rawSha256: string } } };
  const archived = readFileSync(evidencePath);
  assert.equal(receipt.archives.evidence.objectSha256, expectedObject);
  assert.equal(sha256(archived), expectedObject);
  const evidenceBytes = gunzipSync(archived);
  assert.equal(sha256(evidenceBytes), receipt.archives.evidence.rawSha256);
  const evidence = JSON.parse(evidenceBytes.toString("utf8")) as { decisionManifestSha256: string; rows: Wealth[] };
  assert.equal(evidence.decisionManifestSha256, receipt.decisionManifestSha256);
  const bySecurity = new Map(evidence.rows.map((row) => [row.securityId, row]));
  assert.equal(bySecurity.size, evidence.rows.length);
  assert.match(marksSha, /^[0-9a-f]{64}$/);
  const markBytes = readFileSync(marksPath);
  assert.equal(sha256(markBytes), marksSha, "Price marks changed.");
  const marks = JSON.parse(markBytes.toString("utf8")) as Marks;
  assert.equal(marks.schemaVersion, 1);
  assert.equal(marks.scope, "development-qualified-price-marks");
  assert.equal(marks.formationDate, window.formationDate);
  assert.equal(marks.terminalDate, window.terminalDate);
  assert.equal(marks.terminalReportPeriod, window.terminalReportPeriod);
  assert.equal(marks.forecastSha256, expectedForecast);
  assert.equal(marks.registrationSha256, sha256(registrationBytes));
  const alternativeSources = new Set([window.sources.terminal[1].sha256, window.sources.officialTerminalClose?.sha256]);
  const roster = new Set(forecast.roster.map(({ securityId }) => securityId));
  for (const row of marks.rows) {
    assert.ok(roster.has(row.securityId) && row.formationSourceSha256 === window.sources.formation.sha256 &&
      row.terminalSourceSha256 === window.sources.terminal[0].sha256 && alternativeSources.has(row.terminalCheckSha256),
    "Marks must cite the registered sources and original classes.");
  }
  const byMark = new Map(marks.rows.map((row) => [row.securityId, row]));
  assert.equal(byMark.size, marks.rows.length);
  const sourceCache = new Map<string, boolean>();
  const hasSource = (digest: string) => {
    if (!sourceCache.has(digest)) {
      const file = join(sourceDirectory, digest);
      if (!existsSync(file)) sourceCache.set(digest, false);
      else {
        assert.equal(sha256(readFileSync(file)), digest, "Qualified source object changed.");
        sourceCache.set(digest, true);
      }
    }
    return sourceCache.get(digest)!;
  };
  // Recompute from the four pinned sources every time; do not trust a caller-supplied no-lead list.
  const collector = fileURLToPath(new URL("./valuation-research-fair-value-five-year-tail-screen.py", import.meta.url));
  const collected = spawnSync("python3", [collector, forecastPath, archiveDirectory], { maxBuffer: 4 * 1024 * 1024 });
  assert.equal(collected.status, 0, `Tail lead collection failed: ${collected.stderr?.toString("utf8")}`);
  const tail = JSON.parse(collected.stdout.toString("utf8")) as Tail;
  assert.equal(tail.schemaVersion, 1);
  assert.equal(tail.scope, "development-tail-action-leads-not-verification");
  assert.equal(tail.forecastSha256, expectedForecast);
  assert.equal(tail.registrationSha256, sha256(registrationBytes));
  assert.equal(tail.actionFromExclusive, "2025-06-30");
  assert.equal(tail.through, "2025-09-30");
  const byTail = new Map(tail.rows.map((row) => [row.securityId, row]));
  assert.equal(byTail.size, tail.rows.length);
  assert.equal(byTail.size, roster.size);
  const baseline = forecast.variants.filter(({ growthOffsetPp, marginOffsetPp }) => growthOffsetPp === 0 && marginOffsetPp === 0);
  assert.equal(baseline.length, 1);
  assert.equal(baseline[0].estimates.length, forecast.roster.length);
  const dispositions: Record<string, number> = {};
  let adjustedSplits = 0;
  const observations: FairValueObservation[] = forecast.roster.map((row, index) => {
    const tailRow = byTail.get(row.securityId);
    assert.ok(tailRow, "Missing tail-screen disposition.");
    const known = comparablePrice(row, bySecurity.get(row.securityId), byMark.get(row.securityId),
      window.formationDate, registration.actionEvidence.through, hasSource);
    const { price, reason } = applyProvisionalTail(known, tailRow.flags);
    dispositions[reason] = (dispositions[reason] ?? 0) + 1;
    if (price !== null && known.split) adjustedSplits++;
    return { ...row, formation: window.formationDate, profitableOperator: true, observed: { 5: price },
      incumbent: asFairValues(baseline[0].estimates[index]), candidate: asFairValues(forecast.marketAnchoredEstimates[index]) };
  });
  return { role: "development-provisional-five-year-tail-sensitivity", formation: window.formationDate,
    through: window.terminalDate, knownActionProofThrough: registration.actionEvidence.through,
    forecastSha256: expectedForecast, marksSha256: marksSha, tailScreenSha256: sha256(collected.stdout),
    evidenceSha256: receipt.archives.evidence.rawSha256, adjustedSplits, dispositions,
    observations,
    limitation: "Known action proof ends June 30, 2025. No July-September lead is provisional, not proof of continuation or action completeness; ticker-based leads may miss later symbol changes. Single explored formation; no independent validation." };
}

export function run(forecastPath: string, evidencePath: string, marksPath: string, marksSha: string,
  sourceDirectory: string, archiveDirectory: string) {
  const { observations, limitation, ...evidence } =
    readProvisionalFiveYear(forecastPath, evidencePath, marksPath, marksSha, sourceDirectory, archiveDirectory);
  return { ...evidence, overall: summarize(observations),
    atLeast100B: summarize(observations.filter((row) => row.marketCap >= 100_000_000_000)), limitation };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [forecastPath, evidencePath, marksPath, marksSha, sourceDirectory, archiveDirectory, ...extra] = process.argv.slice(2);
  assert.ok(forecastPath && evidencePath && marksPath && marksSha && sourceDirectory && archiveDirectory && !extra.length,
    "Supply frozen forecast, action evidence, marked prices, mark digest, source objects, and archive directory.");
  console.log(JSON.stringify(run(forecastPath, evidencePath, marksPath, marksSha, sourceDirectory, archiveDirectory), null, 2));
}
