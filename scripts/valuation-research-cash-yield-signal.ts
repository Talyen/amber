import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AnnualFinancials } from "../src/lib/finance.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

const horizons = [3, 5, 7] as const;
type Decision = { securityId: string; issuerId: string | null; ticker: string | null; route: string | null; decisionPrice: number | null };
type ObservedAnnual = AnnualFinancials & { evidence?: Record<string, unknown[]> };
type Evidence = { securityId: string; annuals: ObservedAnnual[]; marketCapShares: { value: number } | null };
type Manifest = { decisionAt: string; evidenceSha256: string; artifacts: Record<string, string> };
type Row = { issuerId: string; securityId: string; ticker: string; formationClose: number; marketCap: number; cashYield: number | null };
function valid(value: number | null | undefined): value is number { return value != null && Number.isFinite(value) && value > 0; }
function observed(row: ObservedAnnual, key: string) { return Array.isArray(row.evidence?.[key]) && row.evidence![key].length > 0; }
function checked(path: string, digest: string) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), digest, `Changed frozen formation data at ${path}.`);
  return bytes;
}
function lines<T>(bytes: Buffer) { return bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as T); }

/** Equity cash yield using three reported annual cash margins and the latest reported revenue. */
export function normalizedCashYield(annuals: ObservedAnnual[], marketCap: number): number | null {
  const latest = annuals.at(-1);
  const fiscal = annuals.filter((row) => row.fiscalYear !== "TTM").slice(-3);
  if (!valid(marketCap) || !latest || !valid(latest.revenue) || !observed(latest, "revenue") || fiscal.length !== 3) return null;
  const margins = fiscal.map((row, index) => {
    if (!valid(row.revenue) || !valid(row.capex) || !Number.isFinite(row.operatingCashFlow) ||
        !Number.isFinite(row.sbc) || row.sbc < 0 ||
        !["revenue", "operatingCashFlow", "capex", "sbc"].every((key) => observed(row, key))) return NaN;
    if (index > 0) {
      const gap = (Date.parse(row.periodEndDate ?? "") - Date.parse(fiscal[index - 1].periodEndDate ?? "")) / 86_400_000;
      if (!(gap >= 330 && gap <= 400)) return NaN;
    }
    return (row.operatingCashFlow - row.capex - row.sbc) / row.revenue;
  });
  if (!margins.every(Number.isFinite)) return null;
  const result = margins.sort((a, b) => a - b)[1] * latest.revenue * 1_000_000 / marketCap;
  return valid(result) ? result : null;
}

/** Deterministic weighted empirical quantile: first observation whose cumulative weight reaches p. */
function weightedQuantile(rows: Row[], p: number, total: number) {
  const sorted = [...rows].sort((a, b) => a.cashYield! - b.cashYield! || a.securityId.localeCompare(b.securityId));
  let cap = 0;
  for (const row of sorted) { cap += row.marketCap; if (cap >= p * total) return row.cashYield!; }
  return sorted.at(-1)!.cashYield!;
}
export function centerAndPrice(rows: Row[]) {
  const eligible = rows.filter((row) => valid(row.cashYield) && valid(row.marketCap));
  const signalMarketCap = eligible.reduce((sum, row) => sum + row.marketCap, 0);
  const formationMarketCap = rows.reduce((sum, row) => sum + row.marketCap, 0);
  const low = signalMarketCap > 0 ? weightedQuantile(eligible, 0.10, signalMarketCap) : null;
  const high = signalMarketCap > 0 ? weightedQuantile(eligible, 0.90, signalMarketCap) : null;
  const winsor = (yieldValue: number) => Math.max(low!, Math.min(high!, yieldValue));
  const center = signalMarketCap > 0 ? eligible.reduce((sum, row) => sum + row.marketCap * winsor(row.cashYield!), 0) / signalMarketCap : null;
  return horizons.map((horizon) => {
    const estimates = rows.map((row) => {
      if (!valid(row.cashYield) || center === null) return null;
      const winsorizedYield = winsor(row.cashYield);
      const centeredYield = winsorizedYield - center;
      const factor = Math.exp(0.25 * horizon * centeredYield);
      return { winsorizedYield, centeredYield,
        anchor4: row.formationClose * 1.04 ** horizon * factor,
        anchor8: row.formationClose * 1.08 ** horizon * factor };
    });
    return { horizon, signalIssuerCount: eligible.length, signalMarketCap, formationMarketCap,
      winsorLow: low, winsorHigh: high, centerYield: center, estimates };
  });
}

function main() {
  const [formationPath, output, cohort, ...extra] = process.argv.slice(2);
  const dates = new Map([["2020q2", "2020-06-30"], ["2020q3", "2020-09-30"], ["2021q1", "2021-03-31"]]);
  const decisionDate = dates.get(cohort);
  assert.ok(formationPath && output && decisionDate && !extra.length,
    "Supply SPY freeze directory, a new private output file, and cohort 2020q2, 2020q3 or 2021q1.");
  const registryBytes = readFileSync(new URL(`../research/valuation/operating-size-horizons-${cohort}-freeze.json`, import.meta.url));
  const registry = JSON.parse(registryBytes.toString("utf8")) as { formations: { SPY: { manifestSha256: string } } };
  const manifestDigest = registry.formations.SPY.manifestSha256;
  const manifest = JSON.parse(checked(join(formationPath, "manifest.json"), manifestDigest).toString("utf8")) as Manifest;
  assert.equal(manifest.decisionAt.slice(0, 10), decisionDate);
  const ledger = lines<Decision>(checked(join(formationPath, "decisions.jsonl"), manifest.artifacts["decisions.jsonl"]));
  const evidenceRows = lines<Evidence>(checked(join(formationPath, "evidence.jsonl"), manifest.evidenceSha256));
  const evidence = new Map(evidenceRows.map((row) => [row.securityId, row]));
  assert.equal(evidence.size, evidenceRows.length, "Duplicate evidence securities.");
  const companies = ledger.flatMap((row) => {
    const input = evidence.get(row.securityId);
    const latest = input?.annuals.at(-1);
    if (row.route !== "operating" || !row.issuerId || !row.ticker || !valid(row.decisionPrice) || !input || !latest ||
        !(Number(latest.operatingIncome) > 0 && Number(latest.netIncome) > 0)) return [];
    const marketCap = row.decisionPrice * (input.marketCapShares?.value ?? 0);
    if (!Number.isFinite(marketCap) || marketCap < 10_000_000_000) return [];
    return [{ issuerId: row.issuerId, securityId: row.securityId, ticker: row.ticker,
      formationClose: row.decisionPrice, marketCap, cashYield: normalizedCashYield(input.annuals, marketCap) }];
  });
  const rows = [...Map.groupBy(companies, (row) => row.issuerId).values()].map((group) =>
    group.sort((a, b) => b.marketCap - a.marketCap || a.securityId.localeCompare(b.securityId))[0]);
  assert.ok(rows.length, "No eligible large, profitable operators.");
  const centered = centerAndPrice(rows);
  const bytes = Buffer.from(encode({ schemaVersion: 1, role: "development-outcome-blind-cash-yield-predictor",
    formation: manifest.decisionAt, formationSha256: manifestDigest, registrySha256: sha256(registryBytes),
    predictorSha256: sha256(readFileSync(new URL("./valuation-research-cash-yield-signal.ts", import.meta.url))),
    specification: { signal: "median of last three consecutive annual (operating cash flow - capex - SBC) / revenue, times latest revenue, divided by formation market cap; require positive signal and observed inputs",
      units: "annual financials in USD millions, market capitalization in USD",
      winsor: "formation-cap-weighted empirical 10th and 90th percentiles, first cumulative weight reaching threshold",
      center: "formation-cap weighted mean winsorized cash yield among available signals",
      exposure: 0.25, anchors: [0.04, 0.08], horizons,
      formula: "formationClose * (1 + anchor)^h * exp(exposure * h * (winsorizedYield - center))",
      cohort: "profit-positive operating issuers with formation market cap >= $10B; largest class per issuer" },
    rows, centered }));
  writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ cohort, issuers: rows.length, signalIssuerCount: centered[0].signalIssuerCount,
    signalCapFraction: centered[0].signalMarketCap / centered[0].formationMarketCap, sha256: sha256(bytes) }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
