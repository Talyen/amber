/** Score fixed combinations of archived company forecasts without reading public feeds. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { loadHostedSource } from "./valuation-research-hosted-source.ts";

type BaseRow = { issuerId: string; capitalization: number; actual: number | null; forecastRatios: number[] };
type BaseFormation = { formation: string; terminal: string; indexRatio: number; rows: BaseRow[] };
type Pack = { registrationSha256: string; methods: string[]; panels: Record<string, BaseFormation[]> };
type Registration = { referenceRate: number; discount: number; weightUnits: number; sources: { methods: string[] }[] };
type Row = BaseRow & { weight: number; winner: boolean; incumbentPick: boolean };
type Formation = { day: string; rows: Row[]; largestMatched: Row; matchedWeight: number; picks: number; hurdle: number };
type Component = { index: number; weight: number };

const CAPPED = "equalBlendCappedAt40Pct";
const research = new URL("../research/valuation/", import.meta.url);
const { values } = parseArgs({ options: { pack: { type: "string" }, benchmark: { type: "boolean" }, output: { type: "string" } } });

function prepare(windows: BaseFormation[], horizon: number, rules: Registration) {
  const hurdle = (1 + rules.referenceRate) ** horizon / (1 - rules.discount);
  return windows.toSorted((a, b) => a.formation.localeCompare(b.formation)).map(window => {
    const capital = window.rows.reduce((sum, row) => sum + row.capitalization, 0);
    const rows = window.rows.map(row => ({ ...row, weight: row.capitalization / capital,
      winner: row.actual !== null && row.actual > window.indexRatio / (1 - rules.discount),
      incumbentPick: row.forecastRatios[0] >= hurdle }));
    const matched = rows.filter(row => row.actual !== null);
    assert.ok(matched.length >= 2);
    return { day: window.formation, rows, largestMatched: matched.reduce((a, b) => a.weight >= b.weight ? a : b),
      matchedWeight: matched.reduce((sum, row) => sum + row.weight, 0),
      picks: rows.filter(row => row.incumbentPick).length, hurdle };
  });
}

function* allocations(remaining: number, methods: number, prefix: number[] = []): Generator<number[]> {
  if (methods === 1) {
    yield [...prefix, remaining];
    return;
  }
  for (let units = 0; units <= remaining; units++) {
    yield* allocations(remaining - units, methods - 1, [...prefix, units]);
  }
}

function components(units: number[], total: number) {
  return units.flatMap((count, index) => count ? [{ index, weight: count / total }] : []);
}

function frozenPrice(row: Row, blend: Component[]) {
  return blend.reduce((value, { index, weight }) => value + row.forecastRatios[index] * weight, 0);
}

function scoreFormation(formation: Formation, estimate: (row: Row) => number) {
  let absolute = 0, squared = 0, largestLoss = 0, difference = 0, uncertainty = 0;
  let calls = 0, hits = 0, unresolvedCalls = 0;
  const ranked = formation.rows.map(row => ({ row, price: estimate(row) }));
  for (const { row, price } of ranked) {
    if (price >= formation.hurdle) {
      calls++;
      hits += Number(row.winner);
      unresolvedCalls += Number(row.actual === null);
    }
    if (row.actual === null) {
      uncertainty += row.weight * Math.abs(price - row.forecastRatios[0]);
      continue;
    }
    const error = price - row.actual;
    const loss = Math.abs(error) * row.weight;
    absolute += loss;
    squared += row.weight * error ** 2;
    difference += loss - row.weight * Math.abs(row.forecastRatios[0] - row.actual);
    if (row === formation.largestMatched) largestLoss = loss;
  }
  ranked.sort((a, b) => Math.round(b.price * 1e12) - Math.round(a.price * 1e12) ||
    b.row.weight - a.row.weight || a.row.issuerId.localeCompare(b.row.issuerId));
  let selectedHits = 0, extraHits = 0, extraLow = 0, extraHigh = 0;
  for (const [index, { row }] of ranked.entries()) {
    const selected = index < formation.picks;
    const change = Number(selected) - Number(row.incumbentPick);
    if (row.actual === null) {
      extraLow += Math.min(0, change);
      extraHigh += Math.max(0, change);
    } else if (row.winner) {
      selectedHits += Number(selected);
      extraHits += change;
    }
  }
  return { formation: formation.day, maePp: 100 * absolute / formation.matchedWeight,
    msePp2: 10000 * squared / formation.matchedWeight,
    maeWithoutLargestPp: 100 * (absolute - largestLoss) / (formation.matchedWeight - formation.largestMatched.weight),
    maeDifferenceBoundsPp: [100 * (difference - uncertainty), 100 * (difference + uncertainty)],
    calls, hits, unresolvedCalls, picks: formation.picks, selectedHits,
    extraHitBounds: [extraHits + extraLow, extraHits + extraHigh] };
}

const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

function evaluate(windows: Formation[], estimate: (row: Row) => number) {
  const dates = windows.map(formation => scoreFormation(formation, estimate));
  const total = (key: "calls" | "hits" | "unresolvedCalls" | "picks" | "selectedHits") => dates.reduce((sum, date) => sum + date[key], 0);
  return { maePp: average(dates.map(date => date.maePp)), rmsePp: Math.sqrt(average(dates.map(date => date.msePp2))),
    maeWithoutLargestPp: average(dates.map(date => date.maeWithoutLargestPp)),
    maeDifferenceBoundsPp: [0, 1].map(i => average(dates.map(date => date.maeDifferenceBoundsPp[i]))),
    sameSize: { picks: total("picks"), hits: total("selectedHits"),
      extraHitBounds: [0, 1].map(i => dates.reduce((sum, date) => sum + date.extraHitBounds[i], 0)) },
    threshold: { calls: total("calls"), hits: total("hits"), unresolved: total("unresolvedCalls") }, dates };
}

type Score = ReturnType<typeof evaluate>;
type Candidate = { units: number[]; score: Score };
const epsilon = 1e-9;

function pooledChecks(score: Score, base: Score) {
  return score.maePp < base.maePp - epsilon && score.rmsePp < base.rmsePp - epsilon &&
    score.maeWithoutLargestPp < base.maeWithoutLargestPp - epsilon && score.maeDifferenceBoundsPp[1] < -epsilon &&
    score.sameSize.extraHitBounds[0] >= 0;
}

function everyDateImproves(score: Score, base: Score) {
  return score.dates.every((date, index) => date.maePp < base.dates[index].maePp - epsilon && date.maeDifferenceBoundsPp[1] < -epsilon);
}

function reportCandidate(candidate: Candidate | undefined, methods: string[], three: Formation[], rules: Registration) {
  if (!candidate) return null;
  const blend = components(candidate.units, rules.weightUnits);
  return { weights: Object.fromEntries(blend.map(({ index, weight }) => [methods[index], weight])),
    fiveYear: candidate.score, threeYear: evaluate(three, row => frozenPrice(row, blend)) };
}

async function main() {
  const setupAt = performance.now();
  const registration = readFileSync(new URL("fair-value-model-sweep-registration.json", research));
  const rules = JSON.parse(registration.toString("utf8")) as Registration;
  const receipt = JSON.parse(readFileSync(new URL("fair-value-model-sweep-receipt.json", research), "utf8")) as {
    registrationSha256: string; objects: Record<string, string>;
  };
  process.env.AMBER_RESEARCH_ARCHIVE_MODE ??= "offline";
  const bytes = values.pack ? readFileSync(values.pack) : await loadHostedSource(receipt.objects["panels.json"]);
  assert.equal(sha256(bytes), receipt.objects["panels.json"], "The prepared development data changed.");
  const pack = JSON.parse(bytes.toString("utf8")) as Pack;
  assert.equal(pack.registrationSha256, sha256(registration));
  assert.equal(pack.registrationSha256, receipt.registrationSha256);
  assert.deepEqual(pack.methods, rules.sources.flatMap(source => source.methods));
  assert.equal(pack.methods[0], CAPPED);
  const three = prepare(pack.panels["3"], 3, rules), five = prepare(pack.panels["5"], 5, rules);
  const base = evaluate(five, row => row.forecastRatios[0]);
  const start = performance.now();
  const records = values.output ? [] as Candidate[] : undefined;
  let settings = 0, pooledPasses = 0, allDatesPasses = 0;
  let lowestMae: Candidate | undefined, bestPooled: Candidate | undefined, bestAllDates: Candidate | undefined;
  for (const units of allocations(rules.weightUnits, pack.methods.length)) {
    settings++;
    const blend = components(units, rules.weightUnits);
    const score = evaluate(five, row => frozenPrice(row, blend));
    records?.push({ units, score });
    if (!lowestMae || score.maePp < lowestMae.score.maePp - epsilon) lowestMae = { units, score };
    if (!pooledChecks(score, base)) continue;
    pooledPasses++;
    if (!bestPooled || score.maePp < bestPooled.score.maePp - epsilon) bestPooled = { units, score };
    if (!everyDateImproves(score, base)) continue;
    allDatesPasses++;
    if (!bestAllDates || score.maePp < bestAllDates.score.maePp - epsilon) bestAllDates = { units, score };
  }
  const scoreMs = performance.now() - start;
  if (values.output && records) {
    const manifest = { registrationSha256: pack.registrationSha256, methods: pack.methods, weightUnits: rules.weightUnits };
    const jsonl = [manifest, ...records].map(row => JSON.stringify(row)).join("\n") + "\n";
    writeFileSync(values.output, gzipSync(jsonl), { flag: "wx" });
  }
  const summary = { registrationSha256: pack.registrationSha256, packSha256: receipt.objects["panels.json"],
    methods: pack.methods, settings, pooledPasses, allDatesPasses,
    coverage: Object.fromEntries(([[3, three], [5, five]] as const).map(([horizon, panel]) => [horizon, panel.map(window => ({
      formation: window.day, eligible: window.rows.length, matched: window.rows.filter(row => row.actual !== null).length,
    }))])),
    baseline: { fiveYear: base, threeYear: evaluate(three, row => row.forecastRatios[0]) },
    operatingLead: { fiveYear: evaluate(five, row => row.forecastRatios[1]), threeYear: evaluate(three, row => row.forecastRatios[1]) },
    lowestDevelopmentMae: reportCandidate(lowestMae, pack.methods, three, rules),
    bestPooled: reportCandidate(bestPooled, pack.methods, three, rules),
    bestAllDates: reportCandidate(bestAllDates, pack.methods, three, rules) };
  if (values.benchmark) process.stderr.write(`${settings} settings scored in ${scoreMs.toFixed(1)} ms. Input setup and scoring took ${(performance.now() - setupAt).toFixed(1)} ms.\n`);
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
}

await main();
