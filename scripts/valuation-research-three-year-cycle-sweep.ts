/** Screen the existing company model settings across distinct three-year market cycles. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { capped, evaluatePanel, fixed8, fixed10, grid, growthOnly, lead, prepare,
  type Formation, type Grid, type Pack, type PanelScore, type Row, type Setting } from "./valuation-research-company-sweep.ts";
import { compareCompanyConcordance } from "./valuation-research-company-concordance.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { loadHostedSource } from "./valuation-research-hosted-source.ts";

const research = new URL("../research/valuation/", import.meta.url);
const registration = "fair-value-three-year-cycle-sweep-registration.json";
const modern = "modernThreeYear", modernSensitivity = "modernThreeYearAbove50B";
const primaryGroups = [modern, "olderCycles"];
const separateOlder = ["recovery", "downturn"];
const sensitivityGroups = [modernSensitivity, "olderCyclesAbove50B"];
type Receipt = { forecastSha256?: string; scoreSha256: string; objects: Record<string, string> };
type LegacyForecast = { formation: string; rows?: SourceRow[]; included?: SourceRow[] };
type SourceRow = { securityId: string; price: number; forecasts: { "3": Row["forecasts"] } };
type CycleScore = { formation: string; terminal: string; indexPriceRatio: number; forecastSha256: string;
  cases: { securityId: string; approximateMarketCapUsd: number; observedPrice: number | null }[] };
type Measured = { setting: Setting; byPanel: Record<string, PanelScore> };

function checkedJson<T>(bytes: Buffer, expected: string, name: string): T {
  assert.equal(sha256(bytes), expected, `Unexpected digest for ${name}.`);
  return JSON.parse(bytes.toString("utf8")) as T;
}

async function legacyPanel(year: 2002 | 2005, receipt: Receipt, archivePath?: string) {
  const name = `september-${year}-three-year`;
  const score = checkedJson<CycleScore>(readFileSync(new URL(`fair-value-${name}-scorecard.json`, research)),
    receipt.scoreSha256, name + " scorecard");
  if (receipt.forecastSha256) assert.equal(score.forecastSha256, receipt.forecastSha256);
  const bytes = archivePath ? readFileSync(archivePath) : await loadHostedSource(score.forecastSha256);
  const forecast = checkedJson<LegacyForecast>(bytes, score.forecastSha256, name + " forecast");
  assert.equal(forecast.formation, score.formation);
  const rows = forecast.rows ?? forecast.included;
  assert.ok(rows);
  const bySecurity = new Map(rows.map(row => [row.securityId, row]));
  assert.equal(bySecurity.size, rows.length);
  assert.equal(new Set(score.cases.map(row => row.securityId)).size, rows.length);
  return { formation: score.formation, terminal: score.terminal, indexRatio: score.indexPriceRatio,
    rows: score.cases.map(observation => {
      const row = bySecurity.get(observation.securityId)!;
      assert.ok(row && row.price > 0 && observation.approximateMarketCapUsd > 0);
      const relative = Object.entries(row.forecasts["3"]).map(([model, price]) => [model, price / row.price]);
      return { id: row.securityId, weight: observation.approximateMarketCapUsd,
        actual: observation.observedPrice === null ? null : observation.observedPrice / row.price,
        forecasts: Object.fromEntries(relative) as Row["forecasts"] };
    }) };
}

function capitalCut(formation: Formation, floor: number) {
  return { ...formation, rows: formation.rows.filter(row => row.weight >= floor) };
}

function improvesPrices(candidate: PanelScore, base: PanelScore) {
  const strictlyLower = (next: number, prior: number) => next < prior - 1e-9;
  return strictlyLower(candidate.maePp, base.maePp) && strictlyLower(candidate.rmsePp, base.rmsePp) &&
    strictlyLower(candidate.withoutLargestMaePp, base.withoutLargestMaePp);
}

function preservesSelection(candidate: PanelScore, base: PanelScore) {
  return candidate.hits >= base.hits && (candidate.capitalWeightedRecall ?? 0) >= (base.capitalWeightedRecall ?? 0) - 1e-12;
}

function bestModern(rows: Measured[]) {
  return rows.reduce<Measured | null>((best, row) =>
    !best || row.byPanel[modern].maePp < best.byPanel[modern].maePp - 1e-9 ? row : best, null);
}

async function main() {
  const { values } = parseArgs({ options: { modern: { type: "string" }, recovery: { type: "string" },
    downturn: { type: "string" }, benchmark: { type: "boolean" }, ranking: { type: "boolean" } } });
  process.env.AMBER_RESEARCH_ARCHIVE_MODE ??= "offline";
  const setupStart = performance.now();
  const registrationBytes = readFileSync(new URL(registration, research));
  const setup = JSON.parse(registrationBytes.toString("utf8")) as { inputs: Record<string, string> };
  const pinned = <T>(name: string) => checkedJson<T>(readFileSync(new URL(name, research)), setup.inputs[name], name);
  const modernReceipt = pinned<Receipt>("fair-value-company-sweep-receipt.json");
  const digest = modernReceipt.objects["panels.json"];
  const loadModern = async () => checkedJson<Pack>(values.modern ? readFileSync(values.modern) : await loadHostedSource(digest),
    digest, "modern panel pack");
  const [modernPack, recovery, downturn] = await Promise.all([
    loadModern(),
    legacyPanel(2002, pinned<Receipt>("fair-value-september-2002-three-year-receipt.json"), values.recovery),
    legacyPanel(2005, pinned<Receipt>("fair-value-september-2005-three-year-receipt.json"), values.downturn),
  ]);
  const { grid: options } = pinned<{ grid: Grid }>("fair-value-company-sweep-registration.json");
  assert.equal(modernPack.registrationSha256, setup.inputs["fair-value-company-sweep-registration.json"]);
  const rules = pinned<{ benchmarkRates: number[]; minimumDiscount: number }>("fair-value-undervaluation-registration.json");
  assert.equal(recovery.terminal, downturn.formation);
  assert.ok(modernPack.panels[modern].formations.every(formation => downturn.terminal < formation.formation));
  const older = [recovery, downturn];
  if (values.ranking) {
    assert.ok(!values.benchmark, "Run the ranking comparison separately from sweep benchmarking.");
    const bytes = readFileSync(new URL("fair-value-company-ranking-concordance-registration.json", research));
    const comparison = JSON.parse(bytes.toString("utf8")) as {
      inputs: Record<string, string>; methods: Parameters<typeof compareCompanyConcordance>[1];
    };
    assert.equal(sha256(registrationBytes), comparison.inputs[registration]);
    const inputs = {
      modernThreeYear: modernPack.panels[modern],
      modernThreeYearAbove50B: modernPack.panels[modernSensitivity],
      modernFiveYear: modernPack.panels.modernFiveYear,
      modernFiveYearAbove50B: modernPack.panels.modernFiveYearAbove50B,
      recovery: { horizon: 3, formations: [capitalCut(recovery, 100e9)] },
      recoveryAbove50B: { horizon: 3, formations: [capitalCut(recovery, 50e9)] },
      downturn: { horizon: 3, formations: [capitalCut(downturn, 100e9)] },
      downturnAbove50B: { horizon: 3, formations: [capitalCut(downturn, 50e9)] },
    };
    const panels = Object.fromEntries(Object.entries(inputs).map(([name, { horizon, formations }]) =>
      [name, { horizon, ...compareCompanyConcordance(formations, comparison.methods, rules.minimumDiscount) }]));
    process.stdout.write(JSON.stringify({ registrationSha256: sha256(bytes), modernPackSha256: digest,
      scope: "cutoff-free development comparison", panels }, null, 2) + "\n");
    return;
  }
  const panels = prepare({ ...modernPack, panels: {
    [modern]: modernPack.panels[modern],
    [modernSensitivity]: modernPack.panels[modernSensitivity],
    recovery: { horizon: 3, formations: [capitalCut(recovery, 100e9)] },
    downturn: { horizon: 3, formations: [capitalCut(downturn, 100e9)] },
    olderCycles: { horizon: 3, formations: older.map(formation => capitalCut(formation, 100e9)) },
    olderCyclesAbove50B: { horizon: 3, formations: older.map(formation => capitalCut(formation, 50e9)) },
  } }, rules.benchmarkRates[0], rules.minimumDiscount);

  const measure = (setting: Setting, bySize = false) => Object.fromEntries(Object.entries(panels)
    .map(([name, panel]) => [name, evaluatePanel(panel, setting, bySize, lead)]));
  const controls = { lead: measure(lead), capped: measure(capped), growthOnly: measure(growthOnly),
    fixed8: measure(fixed8), fixed10: measure(fixed10), sizeRanking: measure(capped, true) };
  const settings = grid(options);
  const screeningStart = performance.now();
  const allSettings = settings.map(setting => ({ setting, byPanel: measure(setting) }));
  const measured = allSettings.filter(({ setting }) => setting.anchorWeight < 1);
  const improvesLead = (row: Measured, name: string) => improvesPrices(row.byPanel[name], controls.lead[name]) &&
    preservesSelection(row.byPanel[name], controls.lead[name]);
  const modernPass = measured.filter(row => improvesLead(row, modern));
  const crossEra = modernPass.filter(row => improvesLead(row, "olderCycles"));
  const bothOlder = crossEra.filter(row => separateOlder.every(name => improvesLead(row, name)));
  const above50 = crossEra.filter(row => sensitivityGroups.every(name => improvesLead(row, name)));
  const pairedBounds = crossEra.filter(row => primaryGroups.every(name => row.byPanel[name].maeDifferenceBoundsPp[1] < 0));
  const beatsFixedAndSize = crossEra.filter(row => primaryGroups.every(name =>
    improvesPrices(row.byPanel[name], controls.fixed8[name]) && improvesPrices(row.byPanel[name], controls.fixed10[name]) &&
    row.byPanel[name].hits >= controls.sizeRanking[name].hits));
  const screeningMs = performance.now() - screeningStart;
  const compactSize = Object.fromEntries(Object.entries(controls.sizeRanking)
    .map(([name, { picks, hits, unresolvedPicks, capitalWeightedRecall }]) => [name, { picks, hits, unresolvedPicks, capitalWeightedRecall }]));
  const result = {
    registrationSha256: sha256(registrationBytes), modernPackSha256: digest, scope: "three-year development sensitivity",
    evaluatedSettings: settings.length, settingsWithCompanyForecast: measured.length,
    counts: {
      modernPriceOnly: measured.filter(row => improvesPrices(row.byPanel[modern], controls.lead[modern])).length,
      olderPriceOnly: measured.filter(row => improvesPrices(row.byPanel.olderCycles, controls.lead.olderCycles)).length,
      modernPriceAndSelection: modernPass.length, bothEraPools: crossEra.length, eachOlderCycle: bothOlder.length,
      bothEraPoolsAt50B: above50.length, bothEraPoolsWithMissingPriceBounds: pairedBounds.length,
      bothEraPoolsBeatFixedPriceAndMatchSizeHits: beatsFixedAndSize.length,
    },
    datesByPanel: Object.fromEntries(Object.entries(panels).map(([name, { formations }]) =>
      [name, formations.map(({ formation, terminal, rows }) => ({ formation, terminal, eligible: rows.length }))])),
    controls: { lead: controls.lead, capped: controls.capped, growthOnly: controls.growthOnly,
      fixed8: controls.fixed8, fixed10: controls.fixed10, sizeRanking: compactSize },
    bestModern: bestModern(measured), bestCrossEra: bestModern(crossEra), bestEachOlderCycle: bestModern(bothOlder),
    bestVersusFixedAndSize: bestModern(beatsFixedAndSize),
    ...(values.benchmark ? { timingMs: { setup: screeningStart - setupStart, screening: screeningMs } } : {}),
  };
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

await main();
