import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildScenarioBasis, computeScenarioProjection, type AnnualFinancials, type ScenarioAssumptions,
} from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { fairValueHorizons, marketAnchoredFairValue, projectFutureFairValue } from "./valuation-research-future-fair-value.ts";

type Decision = {
  securityId: string; issuerId: string | null; ticker: string | null;
  route: string | null; datedSic: number | null; decisionPrice: number | null; assumptions: ScenarioAssumptions | null;
  forecast: { fairValue: number | null } | null;
};
type Evidence = {
  securityId: string;
  latest: { filed: string; periodEnd: string };
  businessFacts: ValuationBusinessFacts;
  annuals: AnnualFinancials[];
  marketCapShares: { value: number } | null;
};
type Manifest = { decisionAt: string; evidenceSha256: string; artifacts: Record<string, string> };

function checked(path: string, digest: string) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), digest, `Changed frozen formation data at ${path}.`);
  return bytes;
}

function parseLines<T>(bytes: Buffer) {
  return bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as T);
}

function main() {
  const [formationPath, output, cohort = "2020q2", ...extra] = process.argv.slice(2);
  const developmentDates = new Map([["2020q2", "2020-06-30"], ["2020q3", "2020-09-30"], ["2021q1", "2021-03-31"]]);
  const decisionDate = developmentDates.get(cohort);
  assert.ok(formationPath && output && decisionDate && !extra.length,
    "Supply the SPY freeze directory, a new private output file and optionally 2020q2, 2020q3 or 2021q1.");
  const start = performance.now();
  const registry = JSON.parse(readFileSync(
    new URL(`../research/valuation/operating-size-horizons-${cohort}-freeze.json`, import.meta.url), "utf8",
  )) as { formations: { SPY: { manifestSha256: string } } };
  const manifestDigest = registry.formations.SPY.manifestSha256;
  const manifest = JSON.parse(checked(join(formationPath, "manifest.json"), manifestDigest).toString("utf8")) as Manifest;
  assert.equal(manifest.decisionAt.slice(0, 10), decisionDate);
  const ledger = parseLines<Decision>(checked(join(formationPath, "decisions.jsonl"), manifest.artifacts["decisions.jsonl"]));
  const evidence = new Map(parseLines<Evidence>(checked(join(formationPath, "evidence.jsonl"), manifest.evidenceSha256))
    .map((row) => [row.securityId, row]));
  const companies = ledger.flatMap((row) => {
    const input = evidence.get(row.securityId);
    const latest = input?.annuals.at(-1);
    if (row.route !== "operating" || !row.issuerId || !row.ticker || !row.decisionPrice || !input || !latest ||
        !(Number(latest.operatingIncome) > 0 && Number(latest.netIncome) > 0)) return [];
    const marketCap = row.decisionPrice * (input.marketCapShares?.value ?? 0);
    if (!Number.isFinite(marketCap) || marketCap < 10_000_000_000) return [];
    const basis = buildScenarioBasis({
      ticker: row.ticker, cik: row.issuerId, sector: "", sic: row.datedSic ?? undefined,
      businessFacts: input.businessFacts, price: row.decisionPrice, priceAsOf: manifest.decisionAt.slice(0, 10),
      cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0, annuals: input.annuals,
      lastFiling: { date: input.latest.filed, periodEnd: input.latest.periodEnd },
    }, Date.parse(manifest.decisionAt), { business: "operating", cyclical: row.datedSic === 3674 });
    return [{ issuerId: row.issuerId, securityId: row.securityId, ticker: row.ticker,
      formationClose: row.decisionPrice, marketCap, basis, assumptions: row.assumptions,
      todayFairValue: row.forecast?.fairValue ?? null }];
  });
  // Class choice and cohort weights are set before looking at any endpoint.
  const jobs = [...Map.groupBy(companies, (row) => row.issuerId).values()].map((rows) =>
    rows.sort((a, b) => b.marketCap - a.marketCap || a.securityId.localeCompare(b.securityId))[0]);
  assert.ok(jobs.length, "No eligible large, profitable operators.");
  const grid = [];
  if (cohort === "2020q2") {
    for (let growth = -12; growth <= 12; growth++) {
      for (let margin = -20; margin <= 20; margin++) {
        grid.push({ growthOffsetPp: growth / 4, marginOffsetPp: margin / 4 });
      }
    }
  } else {
    grid.push({ growthOffsetPp: 0, marginOffsetPp: 0 });
  }
  const variants = grid.map((candidate) => ({
    ...candidate,
    estimates: jobs.map(({ basis, assumptions }) => {
      if (!assumptions) return fairValueHorizons.map(() => null);
      const projection = computeScenarioProjection(basis, { ...assumptions,
        revGrowth: assumptions.revGrowth + candidate.growthOffsetPp,
        targetMargin: assumptions.targetMargin + candidate.marginOffsetPp });
      const values = projectFutureFairValue(basis, assumptions.lens, projection);
      return fairValueHorizons.map((horizon) => values[horizon]);
    }),
  }));
  const roster = jobs.map(({ issuerId, securityId, ticker, formationClose, marketCap }) =>
    ({ issuerId, securityId, ticker, formationClose, marketCap }));
  const baseline = variants.find(({ growthOffsetPp, marginOffsetPp }) => growthOffsetPp === 0 && marginOffsetPp === 0)!;
  const marketAnchoredEstimates = jobs.map(({ formationClose, todayFairValue }, index) => {
    const [three, five, seven] = baseline.estimates[index];
    const prices = marketAnchoredFairValue({ 3: three, 5: five, 7: seven }, todayFairValue, formationClose);
    return fairValueHorizons.map((horizon) => prices[horizon]);
  });
  const bytes = Buffer.from(encode({
    role: "development-fair-value-forecast-freeze",
    runtime: process.version, forecastedAt: new Date().toISOString(), formation: manifest.decisionAt,
    formationSha256: manifestDigest, engineSha256: sha256(readFileSync(new URL("../src/lib/finance.ts", import.meta.url))),
    formulaSha256: sha256(readFileSync(new URL("./valuation-research-future-fair-value.ts", import.meta.url))),
    horizons: fairValueHorizons, roster, variants, marketAnchoredEstimates,
  }));
  writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ issuers: jobs.length, settings: variants.length, horizons: fairValueHorizons,
    baselineCoverage: fairValueHorizons.map((_, index) => baseline.estimates.filter((row) => row[index] !== null).length),
    sha256: sha256(bytes), elapsedMs: Math.round(performance.now() - start) }));
}

main();
