import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { scoreFutureFairValue, type FairValueObservation } from "./valuation-research-future-fair-value.ts";
import { boundFairValueErrorDifferences } from "./valuation-research-fair-value-missing-price.ts";
import type { CorporateAction, VerifiedQuote } from "./valuation-research-wealth.ts";

const formation = "2020-06-30";
const through = "2025-06-30";
const forecastSpecificationSha256 = "0192b4253b84c3a7bc07abf13e9ef92c78bea767e67a446235e8354e8416caa1";
type Roster = { securityId: string; issuerId: string; marketCap: number; formationClose: number }[];
type Estimates = (number | null)[][];
type WealthRow = { securityId: string; terminalClassCorroborated?: boolean; reason?: string | null;
  fromDecision?: { status: string; entry: VerifiedQuote; actions: CorporateAction[]; endQuotes: Record<string, VerifiedQuote> } };
const asFairValues = ([three, five, seven]: Estimates[number]) => ({ 3: three, 5: five, 7: seven });

export function readVerifiedFiveYear(forecastPath: string, evidencePath: string) {
  const forecastBytes = readFileSync(forecastPath);
  const { forecastedAt, ...forecast } = JSON.parse(forecastBytes.toString("utf8")) as {
    forecastedAt: string; formation: string; roster: Roster;
    variants: { growthOffsetPp: number; marginOffsetPp: number; estimates: Estimates }[];
    marketAnchoredEstimates: Estimates;
  };
  assert.ok(Number.isFinite(Date.parse(forecastedAt)));
  assert.equal(forecast.formation.slice(0, 10), formation);
  assert.equal(sha256(encode(forecast)), forecastSpecificationSha256, "Unexpected frozen forecast content.");
  const receipt = JSON.parse(readFileSync(
    new URL("../research/valuation/pilots/spy-2020q2/final-control-wealth-receipt.json", import.meta.url), "utf8",
  )) as { decisionManifestSha256: string; archives: { evidence: { objectSha256: string; rawSha256: string } } };
  const archived = readFileSync(evidencePath);
  assert.equal(sha256(archived), receipt.archives.evidence.objectSha256, "Unexpected archived evidence object.");
  const evidenceBytes = gunzipSync(archived);
  assert.equal(sha256(evidenceBytes), receipt.archives.evidence.rawSha256);
  const evidence = JSON.parse(evidenceBytes.toString("utf8")) as { decisionManifestSha256: string; rows: WealthRow[] };
  assert.equal(evidence.decisionManifestSha256, receipt.decisionManifestSha256);
  const bySecurity = new Map(evidence.rows.map((row) => [row.securityId, row]));
  assert.equal(bySecurity.size, evidence.rows.length);
  const base = forecast.variants.find(({ growthOffsetPp, marginOffsetPp }) => growthOffsetPp === 0 && marginOffsetPp === 0)!;
  let adjustedSplits = 0;
  const observations: (FairValueObservation & { securityId: string })[] = forecast.roster.map((row, index) => {
    const retained = bySecurity.get(row.securityId);
    const path = retained?.fromDecision;
    const quote = path?.endQuotes[row.securityId];
    let price: number | null = null;
    if (retained?.terminalClassCorroborated && !retained.reason && path?.status === "filled" &&
        path.entry.session === formation && Math.abs(path.entry.close - row.formationClose) <= 1e-7 &&
        quote?.session === through && quote.source?.trim() && Number.isFinite(quote.close) && quote.close > 0 &&
        path.actions.every((action) => action.securityId === row.securityId && action.session > formation &&
          (action.type === "dividend" || action.type === "split" && action.session <= through &&
            action.source?.trim() && Number.isFinite(action.newPerOld) && action.newPerOld > 0))) {
      const splits = path.actions.filter((action) => action.type === "split");
      assert.equal(new Set(splits.map(({ session }) => session)).size, splits.length);
      price = quote.close * splits.reduce((factor, action) => factor * action.newPerOld, 1);
      if (splits.length) adjustedSplits++;
    }
    return { ...row, formation, profitableOperator: true, observed: { 5: price },
      incumbent: asFairValues(base.estimates[index]), candidate: asFairValues(forecast.marketAnchoredEstimates[index]) };
  });
  return { formation, through, evidenceSha256: receipt.archives.evidence.rawSha256, adjustedSplits, observations };
}

function summarize(sample: FairValueObservation[]) {
  const result = scoreFutureFairValue(sample).find((row) => row.horizon === 5)!;
  const [coverage] = result.formations;
  const observed = sample.filter((row) => row.observed[5] !== null);
  return { eligibleIssuers: coverage.eligible, observedIssuers: observed.length, matchedIssuers: coverage.paired,
    observedCapShare: observed.reduce((sum, row) => sum + row.marketCap, 0) / coverage.eligibleMarketCap,
    matchedCapShare: coverage.matchedMarketCap / coverage.eligibleMarketCap,
    incumbentMaePp: result.incumbentMaePp, flatPriceMaePp: result.unchangedPriceMaePp,
    anchoredMaePp: result.candidateMaePp };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [forecastPath, evidencePath, option, ...extra] = process.argv.slice(2);
  assert.ok(forecastPath && evidencePath && !extra.length && (option === undefined || option === "--bounds"),
    "Supply the June 2020 forecast packet and the recorded final-control evidence object, optionally followed by --bounds.");
  const { formation, through, evidenceSha256, adjustedSplits, observations } = readVerifiedFiveYear(forecastPath, evidencePath);
  console.log(JSON.stringify({ role: "development-verified-five-year-price-only", formation, through,
    forecastSpecificationSha256, evidenceSha256, adjustedSplits,
    overall: summarize(observations), atLeast100B: summarize(observations.filter((row) => row.marketCap >= 100_000_000_000)),
    ...(option ? { missingPriceBounds: { overall: boundFairValueErrorDifferences(observations, 5),
      atLeast100B: boundFairValueErrorDifferences(observations.filter((row) => row.marketCap >= 100_000_000_000), 5) } } : {}),
  }, null, 2));
}
