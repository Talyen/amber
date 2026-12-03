/** Explore the working company valuation on a digest-pinned development sample. */
import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { loadHostedSource } from "./valuation-research-hosted-source.ts";

export type Setting = { growthWeight: number; cap: number | null; anchorWeight: number; anchorAnnualRate: number };
export type Row = { id: string; weight: number; actual: number | null;
  forecasts: Record<"upsideProtected" | "growthAtReasonablePrice" | "equalBlendCappedAt40Pct" | "fixed8" | "fixed10", number> };
export type Formation = { formation: string; terminal: string; indexRatio: number; rows: Row[] };
export type Pack = { registrationSha256: string; role: string;
  panels: Record<string, { horizon: number; formations: Formation[] }> };
type PreparedRow = { id: string; lead: number; difference: number; incumbent: number;
  actual: number | null; capitalization: number; winner: boolean };
type PreparedFormation = { rows: PreparedRow[]; knownWeight: number; largest: PreparedRow; shortlistSize: number;
  winnerWeight: number; formation: string; terminal: string };
type Panels = Record<string, { horizon: number; formations: PreparedFormation[] }>;
export type Grid = { growthWeights: number[]; capsAsShareOfStartingPrice: (number | null)[];
  anchorWeights: number[]; anchorAnnualRates: number[] };
export type PanelScore = ReturnType<typeof evaluatePanel>;
type Scores = Record<string, Omit<PanelScore, "maeDifferenceBoundsPp"> & { maeDifferenceVsCappedBoundsPp: number[] }>;

const research = new URL("../research/valuation/", import.meta.url);
const registrationFile = new URL("fair-value-company-sweep-registration.json", research);
const receiptFile = new URL("fair-value-company-sweep-receipt.json", research);
export const growthOnly: Setting = { growthWeight: 1, cap: null, anchorWeight: 0, anchorAnnualRate: 0.10 };
export const lead: Setting = { ...growthOnly, growthWeight: 0 };
export const capped: Setting = { ...growthOnly, growthWeight: 0.5, cap: 0.4 };
export const fixed10: Setting = { ...lead, anchorWeight: 1 };
export const fixed8: Setting = { ...fixed10, anchorAnnualRate: 0.08 };
const oldFiveYear = ["december2000FiveYear", "legacyFiveYearFundWeights"];
const oldPanels = [...oldFiveYear, "legacySevenYear"];

export function grid(options: Grid) {
  const values: Setting[] = [];
  for (const anchorWeight of options.anchorWeights) {
    const rates = anchorWeight === 0 ? [fixed10.anchorAnnualRate] : options.anchorAnnualRates;
    const growthWeights = anchorWeight === 1 ? [0] : options.growthWeights;
    for (const growthWeight of growthWeights) {
      // A cap has no effect when the growth model receives zero weight.
      const caps = growthWeight === 0 ? [null] : options.capsAsShareOfStartingPrice;
      for (const cap of caps) {
        values.push(...rates.map(anchorAnnualRate => ({ growthWeight, cap, anchorWeight, anchorAnnualRate })));
      }
    }
  }
  return values;
}

function evaluatePrice(row: PreparedRow, setting: Setting, anchor: number) {
  const shift = row.difference * setting.growthWeight;
  const cap = setting.cap ?? Infinity;
  const companyPrice = row.lead + Math.max(-cap, Math.min(cap, shift));
  return companyPrice * (1 - setting.anchorWeight) + anchor * setting.anchorWeight;
}

export function prepare(pack: Pack, benchmarkRate: number, discount: number): Panels {
  const close = (left: number, right: number) => Math.abs(left - right) <= 1e-11 * Math.max(1, Math.abs(right));
  return Object.fromEntries(Object.entries(pack.panels).map(([name, panel]) => {
    const { horizon } = panel;
    const hurdle = (1 + benchmarkRate) ** horizon / (1 - discount);
    const formations = panel.formations.map(({ formation, terminal, rows, indexRatio }) => {
      const weight = rows.reduce((sum, row) => sum + row.weight, 0);
      const prepared = rows.map((row): PreparedRow => ({
        id: row.id,
        lead: row.forecasts.upsideProtected,
        difference: row.forecasts.growthAtReasonablePrice - row.forecasts.upsideProtected,
        incumbent: row.forecasts.equalBlendCappedAt40Pct,
        actual: row.actual,
        capitalization: row.weight / weight,
        winner: row.actual !== null && row.actual > indexRatio / (1 - discount),
      }));
      for (const [i, row] of prepared.entries()) {
        assert.ok(close(evaluatePrice(row, capped, 0), row.incumbent), `Capped control differs in ${formation}.`);
        assert.ok(close(rows[i].forecasts.fixed8, 1.08 ** horizon) && close(rows[i].forecasts.fixed10, 1.10 ** horizon));
      }
      const known = prepared.filter(row => row.actual !== null);
      assert.ok(known.length >= 2, `Too few matched outcomes in ${formation}.`);
      const largest = known.reduce((a, b) => a.capitalization >= b.capitalization ? a : b);
      return { rows: prepared, knownWeight: known.reduce((sum, row) => sum + row.capitalization, 0), largest,
        shortlistSize: prepared.filter(row => row.incumbent >= hurdle).length,
        winnerWeight: known.reduce((sum, row) => sum + (row.winner ? row.capitalization : 0), 0), formation, terminal };
    });
    return [name, { horizon, formations }];
  }));
}

export function evaluatePanel(panel: Panels[string], setting: Setting, rankBySize = false, reference = capped) {
  let mae = 0, mse = 0, withoutLargestMae = 0, boundLow = 0, boundHigh = 0;
  let matched = 0, picks = 0, hits = 0, unresolvedPicks = 0, winnerCapital = 0, selectedWinnerCapital = 0;
  const anchor = (1 + setting.anchorAnnualRate) ** panel.horizon;
  const referenceAnchor = (1 + reference.anchorAnnualRate) ** panel.horizon;
  for (const formation of panel.formations) {
    let abs = 0, square = 0, largestLoss = 0, delta = 0, uncertainty = 0;
    const ranking = [];
    for (const row of formation.rows) {
      const price = setting === capped ? row.incumbent : evaluatePrice(row, setting, anchor);
      ranking.push({ row, relativeScore: rankBySize ? 0 : Math.round(price * 1e12) });
      const referencePrice = reference === capped ? row.incumbent : evaluatePrice(row, reference, referenceAnchor);
      if (row.actual === null) {
        uncertainty += Math.abs(price - referencePrice) * row.capitalization;
        continue;
      }
      const error = price - row.actual;
      const loss = Math.abs(error) * row.capitalization;
      abs += loss;
      square += error * error * row.capitalization;
      delta += loss - Math.abs(referencePrice - row.actual) * row.capitalization;
      if (row === formation.largest) largestLoss = loss;
      matched++;
    }
    const { knownWeight, largest, shortlistSize, winnerWeight } = formation;
    mae += abs / knownWeight;
    mse += square / knownWeight;
    withoutLargestMae += (abs - largestLoss) / (knownWeight - largest.capitalization);
    boundLow += delta - uncertainty;
    boundHigh += delta + uncertainty;
    winnerCapital += winnerWeight;
    picks += shortlistSize;
    const ordered = ranking.sort((a, b) => b.relativeScore - a.relativeScore || b.row.capitalization - a.row.capitalization ||
      (a.row.id < b.row.id ? -1 : Number(a.row.id > b.row.id)));
    for (let i = 0; i < shortlistSize; i++) {
      const { row } = ordered[i];
      unresolvedPicks += Number(row.actual === null);
      hits += Number(row.winner);
      if (row.winner) selectedWinnerCapital += row.capitalization;
    }
  }
  const dates = panel.formations.length;
  return { dates, matched, maePp: 100 * mae / dates, rmsePp: 100 * Math.sqrt(mse / dates),
    withoutLargestMaePp: 100 * withoutLargestMae / dates, maeDifferenceBoundsPp: [100 * boundLow / dates, 100 * boundHigh / dates],
    picks, hits, unresolvedPicks, capitalWeightedRecall: winnerCapital ? selectedWinnerCapital / winnerCapital : null };
}

function metrics(panels: Panels, setting: Setting, rankBySize = false): Scores {
  return Object.fromEntries(Object.entries(panels).map(([key, panel]) => {
    const { dates, matched, maePp, rmsePp, withoutLargestMaePp, maeDifferenceBoundsPp, ...selection } =
      evaluatePanel(panel, setting, rankBySize);
    return [key, { dates, matched, maePp, rmsePp, withoutLargestMaePp,
      maeDifferenceVsCappedBoundsPp: maeDifferenceBoundsPp, ...selection }];
  }));
}

function improves(candidate: Scores[string], base: Scores[string]) {
  return candidate.maePp < base.maePp - 1e-9 && candidate.rmsePp < base.rmsePp - 1e-9 &&
    candidate.withoutLargestMaePp < base.withoutLargestMaePp - 1e-9 && candidate.hits >= base.hits;
}

async function main() {
  const { values } = parseArgs({ options: { pack: { type: "string" }, output: { type: "string" }, benchmark: { type: "boolean" } } });
  const setupStart = performance.now();
  const registrationBytes = readFileSync(registrationFile);
  const registration = JSON.parse(registrationBytes.toString("utf8")) as { grid: Grid; inputs: Record<string, string> };
  const expected = JSON.parse(readFileSync(receiptFile, "utf8")) as {
    registrationSha256: string; objects: Record<string, string>;
  };
  const registrationSha256 = sha256(registrationBytes);
  assert.equal(expected.registrationSha256, registrationSha256);
  const digest = expected.objects["panels.json"];
  process.env.AMBER_RESEARCH_ARCHIVE_MODE ??= "offline";
  const bytes = values.pack ? readFileSync(values.pack) : await loadHostedSource(digest);
  assert.equal(sha256(bytes), digest, "This sweep uses the recorded development source pack.");
  const pack = JSON.parse(bytes.toString("utf8")) as Pack;
  assert.equal(pack.registrationSha256, registrationSha256);
  assert.equal(pack.role, "development comparison panels");
  const linkedRules = "fair-value-market-cape-transfer-registration.json";
  const comparisonBytes = readFileSync(new URL(linkedRules, research));
  assert.equal(sha256(comparisonBytes), registration.inputs[linkedRules]);
  const decisionBytes = readFileSync(new URL("fair-value-undervaluation-registration.json", research));
  assert.equal(sha256(decisionBytes), JSON.parse(comparisonBytes.toString("utf8")).callRuleSha256);
  const decisions = JSON.parse(decisionBytes.toString("utf8")) as { benchmarkRates: number[]; minimumDiscount: number };
  const panels = prepare(pack, decisions.benchmarkRates[0], decisions.minimumDiscount);
  const controls = { capped: metrics(panels, capped), lead: metrics(panels, lead), growthOnly: metrics(panels, growthOnly),
    fixed8: metrics(panels, fixed8), fixed10: metrics(panels, fixed10) };
  const sizeShortlist = Object.fromEntries(Object.entries(metrics(panels, capped, true))
    .map(([panel, { picks, hits, unresolvedPicks, capitalWeightedRecall }]) => [panel, { picks, hits, unresolvedPicks, capitalWeightedRecall }]));
  const settings = grid(registration.grid);
  const screeningStart = performance.now();
  const measured = settings.map(setting => ({ setting, byPanel: metrics(panels, setting) }));
  const screeningMs = performance.now() - screeningStart;
  const modernPasses = measured.filter(({ byPanel }) => improves(byPanel.modernFiveYear, controls.capped.modernFiveYear));
  const oldPasses = modernPasses.filter(({ byPanel }) =>
    oldPanels.every(panel => improves(byPanel[panel], controls.capped[panel])));
  const bothModernCuts = modernPasses.filter(({ byPanel }) =>
    improves(byPanel.modernFiveYearAbove50B, controls.capped.modernFiveYearAbove50B));
  const robustMissing = modernPasses.filter(({ byPanel }) => byPanel.modernFiveYear.maeDifferenceVsCappedBoundsPp[1] < 0);
  const winnerCapitalPreserved = modernPasses.filter(({ byPanel }) =>
    (byPanel.modernFiveYear.capitalWeightedRecall ?? 0) >= (controls.capped.modernFiveYear.capitalWeightedRecall ?? 0));
  const bestModern = (rows: typeof measured) => rows.reduce<typeof measured[number] | null>((best, row) =>
    !best || row.byPanel.modernFiveYear.maePp < best.byPanel.modernFiveYear.maePp - 1e-9 ? row : best, null);
  const latestOldClose = oldFiveYear.flatMap(name => panels[name].formations.map(row => row.terminal)).sort().at(-1)!;
  assert.ok(panels.modernFiveYear.formations.every(row => latestOldClose < row.formation));
  const lowestOldMae = measured.reduce((best, row) => {
    const meanOldPriceError = (item: typeof row) => oldFiveYear.reduce((sum, name) => sum + item.byPanel[name].maePp, 0);
    return meanOldPriceError(row) < meanOldPriceError(best) - 1e-9 ? row : best;
  });
  const report = { registrationSha256, panelSha256: digest, scope: "development sensitivity", evaluatedSettings: settings.length,
    counts: { modernPriceAndShortlistPass: modernPasses.length, alsoPass50B: bothModernCuts.length,
      alsoPassEveryOlderPanel: oldPasses.length, modernPassWithMissingPriceBounds: robustMissing.length,
      modernPassPreservingWeightedWinnerCoverage: winnerCapitalPreserved.length },
    byPanel: Object.fromEntries(Object.entries(panels).map(([name, panel]) => [name, { horizon: panel.horizon,
      formations: panel.formations.length, eligible: panel.formations.reduce((sum, group) => sum + group.rows.length, 0) }])),
    controls, sizeShortlist, lowestModernMae: bestModern(measured), bestModernPriceAndShortlist: bestModern(modernPasses),
    bestAcrossOlderPeriods: bestModern(oldPasses), oldFiveYearSelectedSetting: lowestOldMae,
    ...(values.benchmark ? { timingMs: { setup: screeningStart - setupStart, screening: screeningMs } } : {}),
  };
  if (values.output) {
    const lines = measured.map(row => JSON.stringify(row)).join("\n") + "\n";
    writeFileSync(values.output, gzipSync(lines), { flag: "wx" });
  }
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
