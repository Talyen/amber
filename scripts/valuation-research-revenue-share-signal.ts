import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildScenarioBasis, computeScenarioProjection, type AnnualFinancials,
  type FiveYearScenarioResult, type ScenarioAssumptions,
} from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

const horizons = [3, 5, 7] as const;
type Horizon = typeof horizons[number];
type Values = Record<Horizon, number | null>;
type Decision = {
  securityId: string; issuerId: string | null; ticker: string | null;
  route: string | null; datedSic: number | null; decisionPrice: number | null; assumptions: ScenarioAssumptions | null;
};
type Evidence = {
  securityId: string; latest: { filed: string; periodEnd: string }; businessFacts: ValuationBusinessFacts;
  annuals: AnnualFinancials[]; marketCapShares: { value: number } | null;
};
type Manifest = { decisionAt: string; evidenceSha256: string; artifacts: Record<string, string> };

type Row = { issuerId: string; securityId: string; ticker: string; formationClose: number; marketCap: number;
  baseRevenuePerShare: number | null; forecastRevenuePerShare: Values; logAnnualGrowth: Values };

function checked(path: string, digest: string) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), digest, `Changed frozen formation data at ${path}.`);
  return bytes;
}
function lines<T>(bytes: Buffer) {
  return bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as T);
}
function valid(n: number | undefined): n is number { return n !== undefined && Number.isFinite(n) && n > 0; }

/** The incumbent holds shares constant; two extra years use its year-five terminal revenue growth. */
export function revenueShareForecast(baseRevenue: number, projection: FiveYearScenarioResult | null) {
  const y3 = projection?.annualForecasts?.find((row) => row.year === 3);
  const y5 = projection?.annualForecasts?.find((row) => row.year === 5);
  const base = valid(baseRevenue) && valid(y5?.dilutedShares) ? baseRevenue / y5.dilutedShares : null;
  const at3 = valid(y3?.revenueBase) && valid(y3?.dilutedShares) ? y3.revenueBase / y3.dilutedShares : null;
  const at5 = valid(y5?.revenueBase) && valid(y5?.dilutedShares) ? y5.revenueBase / y5.dilutedShares : null;
  const terminalFactor = 1 + (projection?.terminalGrowthPct ?? NaN) / 100;
  const at7 = valid(at5 ?? undefined) && valid(terminalFactor) ? at5! * terminalFactor ** 2 : null;
  const forecast: Values = { 3: at3, 5: at5, 7: valid(at7 ?? undefined) ? at7 : null };
  const growth = Object.fromEntries(horizons.map((h) =>
    [h, valid(base ?? undefined) && valid(forecast[h] ?? undefined) ? Math.log(forecast[h]! / base!) / h : null])) as Values;
  return { base, forecast, growth };
}

/** A formation-cap weighted mean centers each horizon, with missing signals excluded and exposed. */
export function centerAndPrice(rows: Row[]) {
  return horizons.map((horizon) => {
    const eligible = rows.filter((r) => r.logAnnualGrowth[horizon] !== null && valid(r.marketCap));
    const cap = eligible.reduce((sum, r) => sum + r.marketCap, 0);
    const allCap = rows.reduce((sum, r) => sum + r.marketCap, 0);
    const center = cap > 0 ? eligible.reduce((sum, r) => sum + r.marketCap * r.logAnnualGrowth[horizon]!, 0) / cap : null;
    const estimates = rows.map((r) => {
      const signal = r.logAnnualGrowth[horizon];
      if (signal === null || center === null) return null;
      const signalFactor = Math.exp(0.5 * horizon * (signal - center));
      return { centeredLogAnnualGrowth: signal - center,
        anchor4: r.formationClose * 1.04 ** horizon * signalFactor,
        anchor8: r.formationClose * 1.08 ** horizon * signalFactor };
    });
    return { horizon, centerLogAnnualGrowth: center, signalIssuerCount: eligible.length,
      signalMarketCap: cap, formationMarketCap: allCap, estimates };
  });
}

function main() {
  const [formationPath, output, cohort, ...extra] = process.argv.slice(2);
  const developmentDates = new Map([["2020q2", "2020-06-30"], ["2020q3", "2020-09-30"], ["2021q1", "2021-03-31"]]);
  const decisionDate = developmentDates.get(cohort);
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
    if (row.route !== "operating" || !row.issuerId || !row.ticker || !valid(row.decisionPrice ?? undefined) || !input || !latest ||
        !(Number(latest.operatingIncome) > 0 && Number(latest.netIncome) > 0)) return [];
    const marketCap = row.decisionPrice! * (input.marketCapShares?.value ?? 0);
    if (!Number.isFinite(marketCap) || marketCap < 10_000_000_000) return [];
    const basis = buildScenarioBasis({
      ticker: row.ticker, cik: row.issuerId, sector: "", sic: row.datedSic ?? undefined,
      businessFacts: input.businessFacts, price: row.decisionPrice!, priceAsOf: decisionDate,
      cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals: input.annuals,
      lastFiling: { date: input.latest.filed, periodEnd: input.latest.periodEnd },
    }, Date.parse(manifest.decisionAt), { business: "operating", cyclical: row.datedSic === 3674 });
    const projection = row.assumptions ? computeScenarioProjection(basis, row.assumptions) : null;
    const signal = revenueShareForecast(basis.revenue, projection);
    return [{ issuerId: row.issuerId, securityId: row.securityId, ticker: row.ticker,
      formationClose: row.decisionPrice!, marketCap, baseRevenuePerShare: signal.base,
      forecastRevenuePerShare: signal.forecast, logAnnualGrowth: signal.growth }];
  });
  const rows = [...Map.groupBy(companies, (row) => row.issuerId).values()].map((group) =>
    group.sort((a, b) => b.marketCap - a.marketCap || a.securityId.localeCompare(b.securityId))[0]);
  assert.ok(rows.length, "No eligible large, profitable operators.");
  const centered = centerAndPrice(rows);
  const bytes = Buffer.from(encode({ schemaVersion: 1, role: "development-outcome-blind-revenue-share-predictor",
    formation: manifest.decisionAt, formationSha256: manifestDigest, registrySha256: sha256(registryBytes),
    engineSha256: sha256(readFileSync(new URL("../src/lib/finance.ts", import.meta.url))),
    predictorSha256: sha256(readFileSync(new URL("./valuation-research-revenue-share-signal.ts", import.meta.url))),
    specification: { base: "incumbent basis revenue divided by incumbent projection shares",
      year3and5: "incumbent annual forecasts", year7: "year5 revenue per share grown twice at incumbent terminal growth",
      shareCount: "constant, as in incumbent projection", center: "formation market capitalization weighted mean log annual growth among available signals",
      exposure: 0.5, anchors: [0.04, 0.08], formula: "formationClose * (1 + anchor)^h * exp(exposure * h * (logAnnualGrowth - center))",
      cohort: "profit-positive operating issuers with formation market cap >= $10B; largest class per issuer" },
    rows, centered }));
  writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ cohort, issuers: rows.length, coverage: centered.map(({ horizon, signalIssuerCount, signalMarketCap, formationMarketCap }) =>
    ({ horizon, signalIssuerCount, signalCapFraction: signalMarketCap / formationMarketCap })), sha256: sha256(bytes) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
