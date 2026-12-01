import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { reconstructBenchmark } from "./valuation-research-benchmark-track.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";

type Pin = { name: string; sha256: string };
type Delivery = {
  schemaVersion: number; from: string; through: string; runnerSha256: string;
  benchmarkInputs: Pin[]; supportingFiles: Pin[];
  benchmarks: { ticker: string; closeSessions: number; sponsorDistributions: number; grossGrowth: number }[];
};

const [folder, calendarPath, deliveryPath, windowStart, windowEnd, ...extra] = process.argv.slice(2);
assert.ok(folder && calendarPath && deliveryPath && !extra.length && Boolean(windowStart) === Boolean(windowEnd),
  "Supply the market input directory, calendar, normalization receipt, and optionally both comparison window dates.");
const calendarContents = readFileSync(calendarPath);
const deliveryContents = readFileSync(deliveryPath);
const delivery = JSON.parse(deliveryContents.toString("utf8")) as Delivery;
assert.equal(delivery.schemaVersion, 1);
const inputDigests = new Set(delivery.benchmarkInputs.map(({ sha256 }) => sha256));
const sources = new Map(delivery.supportingFiles.map((pin) => {
  assert.match(pin.name, /^[\w.-]+$/);
  assert.ok(![".", ".."].includes(pin.name));
  const bytes = readFileSync(resolve(folder, pin.name));
  assert.equal(sha256(bytes), pin.sha256, pin.name);
  return [pin.sha256, bytes] as const;
}));
const originals = new Set([...sources.keys()].filter((digest) => !inputDigests.has(digest)));
const calendar = readProspectiveCalendar(JSON.parse(calendarContents.toString("utf8")));
const sessions = calendar.sessionsBetween(delivery.from, delivery.through);
const window = windowStart && windowEnd ? calendar.sessionsBetween(windowStart, windowEnd) : null;
if (window) {
  assert.ok(window.length > 1 && windowStart >= delivery.from && windowEnd <= delivery.through);
  assert.equal(window[0].date, windowStart);
  assert.equal(window.at(-1)?.date, windowEnd);
}
const comparisons = delivery.benchmarkInputs.map((pin) => {
  const bytes = sources.get(pin.sha256);
  assert.ok(bytes, pin.name);
  const { track, coverage } = reconstructBenchmark(JSON.parse(bytes.toString("utf8")), sessions, originals);
  const expected = delivery.benchmarks.find(({ ticker }) => ticker === track.id);
  assert.ok(expected, track.id);
  assert.equal(coverage.sessions, expected.closeSessions);
  assert.equal(coverage.distributions, expected.sponsorDistributions);
  const grossGrowth = track.levels.at(-1)!.close;
  assert.ok(Math.abs(grossGrowth - expected.grossGrowth) < 1e-12, track.id);
  let holdingPeriod;
  if (window) {
    const levels = track.levels.filter(({ session }) => session >= windowStart && session <= windowEnd);
    assert.deepEqual(levels.map(({ session }) => session), window.map(({ date }) => date));
    holdingPeriod = { from: windowStart, through: windowEnd, sessions: levels.length, grossGrowth: levels.at(-1)!.close / levels[0].close };
  }
  return { ...expected, benchmarkInputsSha256: pin.sha256, reconstructedGrossGrowth: grossGrowth, ...(holdingPeriod ? { holdingPeriod } : {}) };
});
assert.equal(comparisons.length, delivery.benchmarks.length);
console.log(JSON.stringify({ schemaVersion: 1, mode: "no-cost benchmark source rehearsal",
  from: delivery.from, through: delivery.through, lastClose: calendar.session(delivery.through).closeAt,
  normalizationReceiptSha256: sha256(deliveryContents), normalizerSha256: delivery.runnerSha256,
  calendarSha256: sha256(calendarContents), sources: delivery.supportingFiles, benchmarks: comparisons,
}, null, 2));
