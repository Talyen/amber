/** Check whether repeated issuers account for the historical price accuracy advantage. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summarizeIssuerAccuracy } from "./valuation-research-company-breadth.ts";
import { outcomeResearchFile } from "./valuation-research-company-outcome-cohorts.ts";
import type { Formation, Pack, Row } from "./valuation-research-company-sweep.ts";
import { companyMaeDifferenceBounds } from "./valuation-research-disjoint.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

type Method = keyof Row["forecasts"];
type Rules = { panelReceiptSha256: string; comparisonPanels: string[]; primaryPanel: string;
  workingByHorizon: Record<number, Method>; methods: Method[] };
const controls = ["fixed8", "fixed10"] as const;

function average(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function evaluate(rowsByIssuer: Row[][], methods: Method[], working: Method) {
  const matched = rowsByIssuer.map(rows => rows.flatMap(row => {
    const { id, weight, actual, forecasts } = row;
    if (actual === null) return [];
    return [{ issuerId: id, weight, errorsPp: Object.fromEntries(methods.map(
      method => [method, 100 * (forecasts[method] - actual)]
    )) }];
  }));
  const eligible = rowsByIssuer.flatMap(rows => {
    // Split one mean capitalization weight over all eligible appearances.
    const weight = average(rows.map(row => row.weight)) / rows.length;
    return rows.map(row => ({ ...row, weight, price: 1, observed: row.actual }));
  });
  const bounds = Object.fromEntries(controls.map(control => [control, companyMaeDifferenceBounds(eligible, working, control)]));
  return { eligibleObservations: eligible.length, eligibleIssuers: rowsByIssuer.length, ...summarizeIssuerAccuracy(matched, methods),
    workingMaeDifferenceBoundsPp: bounds };
}

function matchedFormationAccuracy(formations: Formation[], methods: Method[]) {
  const matched = formations.map(formation => formation.rows.filter(row => row.actual !== null)).filter(rows => rows.length);
  return Object.fromEntries(methods.map(method => [method, average(matched.map(rows => {
    const capital = rows.reduce((sum, row) => sum + row.weight, 0);
    const error = rows.reduce((sum, row) => sum + row.weight * Math.abs(row.forecasts[method] - row.actual!), 0);
    return 100 * error / capital;
  }))]));
}

function compare(panel: Pack["panels"][string], rules: Rules) {
  const formations = panel.formations.toSorted((a, b) => a.formation.localeCompare(b.formation));
  assert.ok(formations.length > 1);
  assert.ok(formations.every(window => new Set(window.rows.map(row => row.id)).size === window.rows.length));
  const rows = formations.flatMap(window => window.rows);
  assert.ok(rows.every(row => /^\d{10}$/.test(row.id) && row.weight > 0 && Number.isFinite(row.weight) &&
    (row.actual === null || row.actual >= 0 && Number.isFinite(row.actual))));
  const issuers = [...Map.groupBy(rows, row => row.id).values()];
  const largest = issuers.toSorted((a, b) => average(b.map(row => row.weight)) - average(a.map(row => row.weight)) ||
    a[0].id.localeCompare(b[0].id))[0];
  const working = rules.workingByHorizon[panel.horizon];
  assert.ok(working);
  return { horizon: panel.horizon, formations: formations.length, workingForecast: working,
    equalFormationMatchedMaePp: matchedFormationAccuracy(formations, rules.methods),
    oneWeightPerIssuer: evaluate(issuers, rules.methods, working),
    withoutLargestIssuer: { omittedIssuerId: largest[0].id,
      ...evaluate(issuers.filter(group => group !== largest), rules.methods, working) },
    earliestEligibleAppearance: evaluate(issuers.map(group => [group[0]]), rules.methods, working) };
}

const bytes = readFileSync(outcomeResearchFile("development-issuer-accuracy-registration"));
const rules = JSON.parse(bytes.toString("utf8")) as Rules;
const receipt = readFileSync(outcomeResearchFile("company-sweep-receipt"));
assert.equal(sha256(receipt), rules.panelReceiptSha256);
const digest = (JSON.parse(receipt.toString("utf8")) as { objects: Record<string, string> }).objects["panels.json"];
assert.ok(process.argv.length === 3, "Supply the archived development panels.");
const archive = readFileSync(process.argv[2]);
assert.equal(sha256(archive), digest);
const { panels } = JSON.parse(archive.toString("utf8")) as Pack;
const reports = Object.fromEntries(rules.comparisonPanels.map(name => [name, compare(panels[name], rules)]));
const primary = reports[rules.primaryPanel];
const robustVersusFixed = Object.fromEntries(controls.map(control => [control,
  [primary.oneWeightPerIssuer, primary.withoutLargestIssuer, primary.earliestEligibleAppearance].every(
    report => report.workingMaeDifferenceBoundsPp[control][1] < 0
  )]));
console.log(JSON.stringify({ registrationSha256: sha256(bytes), developmentPackSha256: digest, robustVersusFixed, reports }, null, 2));
