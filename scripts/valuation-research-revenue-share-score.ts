import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readDevelopmentPriceWindows } from "./valuation-research-fair-value-growth-screen.ts";
import { joinSignal, loadSignalPackets, scoreSignal, signalPriceGrowthBps, type SignalRegistration } from "./valuation-research-fair-value-signal-score.ts";

const [packetDirectory, ...priceInputs] = process.argv.slice(2);
assert.ok(packetDirectory, "Supply frozen revenue-signal directory followed by the seven price-window inputs.");
const registrationBytes = readFileSync(new URL("../research/valuation/fair-value-revenue-share-registration.json", import.meta.url));
const registration = JSON.parse(registrationBytes.toString()) as {
  schemaVersion: number; packetSha256: SignalRegistration["packetSha256"];
  annualPriceGrowthBps: [400, 800]; companyGrowthExposure: number;
};
assert.equal(registration.schemaVersion, 1);
assert.deepEqual(registration.annualPriceGrowthBps, signalPriceGrowthBps);
const packets = loadSignalPackets(packetDirectory, { packetRole: "development-outcome-blind-revenue-share-predictor",
  exposure: registration.companyGrowthExposure, packetSha256: registration.packetSha256 });
const windows = readDevelopmentPriceWindows(priceInputs);
const preserveReceiptShape = (score: ReturnType<typeof scoreSignal>[number]["overall"]) => ({
  matchedIssuers: score.matchedIssuers, matchedCapShare: score.matchedCapShare, fixedGrowthMaePp: score.fixedGrowthMaePp,
  revenueGrowthMaePp: score.adjustedGrowthMaePp, revenueMinusFixedBoundsPp: score.adjustedMinusFixedBoundsPp,
});
const formations = windows.map((window, index) => {
  const { formation, through, horizon } = window;
  const comparisons = scoreSignal(window, joinSignal(window, packets[index])).map(({ annualPriceGrowthBps, overall, atLeast100B }) =>
    ({ annualPriceGrowthBps, overall: preserveReceiptShape(overall), atLeast100B: preserveReceiptShape(atLeast100B) }));
  return { formation, through, horizon, comparisons };
});
console.log(JSON.stringify({ role: "development-revenue-share-price-comparison", registrationSha256: sha256(registrationBytes), formations }, null, 2));
