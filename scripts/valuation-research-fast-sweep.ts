import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import * as currentModel from "../src/lib/finance.ts";
import {
  prepareBacktestBaseline, readObservations, type BacktestEngine,
} from "./valuation-backtest-metrics.ts";

const archiveDigest = "e502337448eae4bdc2da6518a90d904bdd416e90ce07eff1787154eb41d864e0";
const archivedIncumbent = "ledger/models/ff61e2ddb9c886ffffc0a15b4f05d1b1289b407ea2c483767132f33f402f5303";
const panelNames = ["window-core", "five-core", "large", "mid", "small-extra"];
const horizons = [3, 5, 7] as const;
const weightSteps = 20;
const predictors = ["incumbent", "priorChallenger", "legacyCashYield", "fixed10"] as const;
type Candidate = { weights: number[]; offsetPp: number };
type Row = { formation: string; issuer: string; predictions: number[]; growth: number[]; actual: number[] };

function readGrid(): Candidate[] {
  const grid: Candidate[] = [];
  for (let incumbent = 0; incumbent <= weightSteps; incumbent++) {
    for (let prior = 0; prior <= weightSteps - incumbent; prior++) {
      for (let cash = 0; cash <= weightSteps - incumbent - prior; cash++) {
        const weights = [incumbent, prior, cash, weightSteps - incumbent - prior - cash]
          .map((weight) => weight / weightSteps);
        for (let offset = -4; offset <= 4; offset++) grid.push({ weights, offsetPp: offset / 2 });
      }
    }
  }
  return grid;
}

function forecast(row: Row, { weights, offsetPp }: Candidate): number {
  return offsetPp + row.predictions[0] * weights[0] + row.predictions[1] * weights[1] +
    row.predictions[2] * weights[2] + row.predictions[3] * weights[3];
}

function score(groups: Row[][], candidate: Candidate): number {
  let meanFormationMae = 0;
  for (const group of groups) {
    let error = 0;
    for (const row of group) {
      const prediction = forecast(row, candidate);
      error += Math.abs(prediction - row.actual[0]) + Math.abs(prediction - row.actual[1]) +
        Math.abs(prediction - row.actual[2]);
    }
    meanFormationMae += error / (horizons.length * group.length);
  }
  return meanFormationMae / groups.length;
}

function ranking(groups: Row[][], { weights }: Candidate) {
  const excess = [0, 0, 0];
  for (const group of groups) {
    const sorted = group.map(({ predictions, growth }) => ({
      // The flat anchor and offset are constant within a formation.
      score: predictions[0] * weights[0] + predictions[1] * weights[1] + predictions[2] * weights[2], growth,
    })).sort((a, b) => b.score - a.score);
    const slots = Math.ceil(sorted.length / 5);
    const cutoff = sorted[slots - 1].score;
    const higher = sorted.filter((row) => row.score > cutoff);
    const ties = sorted.filter((row) => row.score === cutoff);
    horizons.forEach((years, index) => {
      const totalGrowth = (rows: typeof sorted) => rows.reduce((sum, row) => sum + row.growth[index], 0);
      const top = (totalGrowth(higher) + (slots - higher.length) * totalGrowth(ties) / ties.length) / slots;
      excess[index] += 100 * (top ** (1 / years) - (totalGrowth(sorted) / sorted.length) ** (1 / years));
    });
  }
  return excess.map((value) => groups.length ? value / groups.length : null);
}

async function main() {
  const { values } = parseArgs({ options: {
    archive: { type: "string" }, panel: { type: "string", default: "window-core" }, output: { type: "string" },
    benchmark: { type: "boolean" }, "archived-incumbent": { type: "boolean" },
    hosted: { type: "boolean" }, retain: { type: "boolean" },
  } });
  const { archive, panel: panelName, output, hosted, retain } = values;
  if (Boolean(hosted) === Boolean(archive) || (retain ? !archive : !output) || !panelNames.includes(panelName)) {
    throw new Error("Use --archive <recorded development tar.gz> or --hosted, with --output <new JSON file>. For archive installation, use --archive <file> --retain.");
  }
  const setupStart = performance.now();
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const archiveBytes = hosted
    ? await (await import("./valuation-research-hosted-source.ts")).loadHostedSource(archiveDigest)
    : readFileSync(archive!);
  if (digest(archiveBytes) !== archiveDigest) throw new Error("Expected the recorded development replay archive.");
  if (retain) {
    const stored = await (await import("./valuation-research-hosted-source.ts")).saveHostedSource(archiveBytes);
    console.log(`Verified private development archive ${stored} (${archiveBytes.length} bytes).`);
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "amber-development-sweep-"));
  try {
    // Use the verified bytes for every extraction, including the runnable models.
    const retained = join(directory, "development.tar.gz");
    writeFileSync(retained, archiveBytes);
    const selected = `panels/${panelName}.json`;
    const archivedScorer = "replay/scripts/valuation-backtest-metrics.ts";
    execFileSync("tar", ["-xf", retained, "-C", directory, selected, archivedScorer, "candidate/", `${archivedIncumbent}/`]);
    const panelBytes = readFileSync(join(directory, selected));
    const panel = readObservations(JSON.parse(panelBytes.toString("utf8")));
    // The prior experiment used a historical input field passed by its frozen scorer.
    const replay = await import(pathToFileURL(join(directory, archivedScorer)).href) as
      typeof import("./valuation-backtest-metrics.ts");
    const loadEngine = async (root: string) =>
      await import(pathToFileURL(join(directory, root, "lib/finance.ts")).href) as BacktestEngine;
    const baseline: BacktestEngine = values["archived-incumbent"] ? await loadEngine(archivedIncumbent) : currentModel;
    const prior = await loadEngine("candidate");
    const prepared = (values["archived-incumbent"] ? replay.prepareBacktestBaseline : prepareBacktestBaseline)(panel, baseline);
    const priorForecasts = replay.prepareBacktestBaseline(panel, prior).forecasts;
    const rows = panel.flatMap(({ formation, snapshot, results }, index): Row[] => {
      const incumbent = prepared.forecasts[index].value;
      const previous = priorForecasts[index].value;
      if (incumbent?.lens !== "fcf" && previous?.lens !== "fcf") return [];
      const predictions = [incumbent?.shareholderIrr, previous?.shareholderIrr, incumbent?.constantMultipleReturn, 10];
      const growth = horizons.map((horizon) => results[horizon]?.totalGrowth);
      const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
      if (!predictions.every(finite) || !growth.every(finite)) return [];
      const actual = growth.map((value, index) => 100 * (value ** (1 / horizons[index]) - 1));
      return [{ formation, issuer: snapshot.cik || snapshot.ticker, predictions, growth, actual }];
    });
    const groups = [...Map.groupBy(rows, (row) => row.formation).values()];
    if (!groups.length) throw new Error("This panel has no matched complete three-, five- and seven-year windows.");
    const setupMs = performance.now() - setupStart;

    const grid = readGrid();
    const start = performance.now();
    const scores = grid.map((candidate) => ({ ...candidate, maePp: score(groups, candidate) }))
      .sort((a, b) => a.maePp - b.maePp);
    const rankGroups = groups.filter((group) => group.length >= 5);
    const rankings = new Map<string, ReturnType<typeof ranking>>();
    const ranks = (candidate: Candidate) => {
      const key = candidate.weights.join(",");
      const cached = rankings.get(key);
      if (cached) return cached;
      const measured = ranking(rankGroups, candidate);
      rankings.set(key, measured);
      return measured;
    };
    const rankAverage = (candidate: Candidate) => ranks(candidate).reduce<number>((sum, value) => sum + (value ?? 0), 0) /
      horizons.length;
    const reference = { weights: [1, 0, 0, 0], offsetPp: 0 };
    const referenceRank = rankAverage(reference);
    const balanced = rankGroups.length ? scores.find((candidate) => rankAverage(candidate) >= referenceRank) : undefined;
    const screeningMs = performance.now() - start;
    const details = (candidate: Candidate) => ({
      maePp: score(groups, candidate),
      byHorizon: horizons.map((years, index) => ({
        years,
        maePp: groups.reduce((sum, group) => sum + group.reduce(
          (error, row) => error + Math.abs(forecast(row, candidate) - row.actual[index]), 0) / group.length, 0) / groups.length,
        observedTopFifthVsSamplePp: ranks(candidate)[index],
      })),
      formationsBetterThanIncumbent: groups.filter((group) => score([group], candidate) < score([group], reference)).length,
      rankingFormations: rankGroups.length,
    });
    const controls = Object.fromEntries(predictors.map((name, index) => [name,
      details({ weights: predictors.map((_, position) => Number(index === position)), offsetPp: 0 })]));
    const shortlist = scores.slice(0, 5).map((candidate) => ({ ...candidate, ...details(candidate) }));

    let fullBacktestMs: number | undefined;
    if (values.benchmark) {
      // Use the existing batch runner's cached incumbent while timing a full candidate.
      const check = () => replay.compareForecasts(panel, baseline, prior, "return-window-error", prepared).operatingCashReturnWindow;
      const full = check();
      const expected = [full.formationWeightedMae.baselineMae, full.formationWeightedMae.candidateMae,
        full.formationWeightedMae.benchmarkMae, full.formationWeightedMae.fixedTenPercentMae];
      if (full.averageHorizonError.paired !== rows.length || predictors.some((name, index) =>
        expected[index] == null || Math.abs(controls[name].maePp - expected[index]!) > 1e-9)) {
        throw new Error("Cached scores do not match the full backtest's four controls.");
      }
      const benchmarkStart = performance.now();
      for (let trial = 0; trial < 5; trial++) check();
      fullBacktestMs = (performance.now() - benchmarkStart) / 5;
    }
    writeFileSync(output!, JSON.stringify({
      role: "exploratory-development-selected-outcomes",
      archiveDigest, panel: panelName, panelDigest: digest(panelBytes),
      incumbent: values["archived-incumbent"] ? archivedIncumbent : {
        financeSha256: digest(readFileSync(new URL("../src/lib/finance.ts", import.meta.url))),
      },
      node: process.version, predictors, horizons, panelRows: panel.length, paired: rows.length,
      issuers: new Set(rows.map(({ issuer }) => issuer)).size, formations: groups.length,
      formationDates: [...new Set(rows.map(({ formation }) => formation))].sort(),
      timing: { setupMs, screeningMs, fullBacktestMs },
      controls, shortlist, lowestErrorWithIncumbentRanking: balanced ? { ...balanced, ...details(balanced) } : null, scores,
    }) + "\n", { flag: "wx" });
    console.log(`Screened ${scores.length.toLocaleString("en-US")} settings on ${rows.length} matched observations at years 3, 5 and 7.`);
    console.log(`Setup ${setupMs.toFixed(1)} ms, screening ${screeningMs.toFixed(1)} ms${fullBacktestMs === undefined
      ? "" : `, full backtest ${fullBacktestMs.toFixed(1)} ms per candidate (four controls matched)`}.`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Development sweep failed (SQLSTATE ${code}).`
    : error instanceof Error ? error.message : "Development sweep failed.");
  process.exitCode = 1;
});
