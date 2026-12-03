import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateValuationSnapshot, type AnnualFinancials, type CompanySnapshot } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { fairValueHorizons, marketAnchoredFairValue, projectFutureFairValue } from "./valuation-research-future-fair-value.ts";

type Roster = { securityId: string; issuerId: string; ticker: string; marketCap: number; formationClose: number };
type Forecast = { role: string; formation: string; forecastedAt: string; roster: Roster[];
  variants: { growthOffsetPp: number; marginOffsetPp: number; estimates: (number | null)[][] }[];
  marketAnchoredEstimates: (number | null)[][] };
type SplitInput = { securityId: string; ticker: string; inputs: {
  filing: { cik: string; sic: number; filed: string; periodEnd: string; accession: string; form: "10-Q" | "10-K" };
  annuals: AnnualFinancials[]; businessFacts: ValuationBusinessFacts;
} };
type SourceRow = { securityId: string; exchange: CompanySnapshot["exchange"] };
type PriceProof = { role: string; registrationSha256: string; formation: string;
  rows: { securityId: string; ticker: string; formationClose: string; outstandingShares: number; dilutedShares: number }[] };

const [bundle, output, frozenAt = new Date().toISOString(), ...extra] = process.argv.slice(2);
assert.ok(bundle && output && !extra.length, "Supply the verified formation bundle, forecast output and optional original freeze timestamp for replay.");
assert.ok(Number.isFinite(Date.parse(frozenAt)));
const registrationBytes = readFileSync(new URL("../research/valuation/fair-value-september-2023-price-extension-registration.json", import.meta.url));
const registration = JSON.parse(registrationBytes.toString()) as { formation: string; closeAt: string;
  originalForecastSha256: string; financialLedgerSha256: string; splitInputsSha256: string };
assert.ok(Date.parse(frozenAt) >= Date.parse(registration.closeAt));
const input = (name: string, expected: string) => {
  const raw = readFileSync(join(bundle, name));
  assert.equal(sha256(raw), expected, `Changed formation input: ${name}`);
  return JSON.parse(raw.toString());
};
const original = input("original-forecast.json", registration.originalForecastSha256) as Forecast;
assert.equal(original.role, "development-fair-value-forecast-freeze");
assert.equal(original.formation.slice(0, 10), registration.formation);
assert.equal(original.variants.length, 1);
assert.deepEqual([original.variants[0].growthOffsetPp, original.variants[0].marginOffsetPp], [0, 0]);
const sources = new Map((input("financial-ledger.json", registration.financialLedgerSha256) as SourceRow[]).map((row) => [row.securityId, row]));
const financials = input("split-inputs.json", registration.splitInputsSha256) as { cases: SplitInput[] };
const verifier = fileURLToPath(new URL("./valuation-research-2023-price-formation-proof.py", import.meta.url));
const proofBytes = execFileSync("python3", ["-B", verifier, bundle]);
const proof = JSON.parse(proofBytes.toString()) as PriceProof;
assert.equal(proof.role, "price-only-formation-proof");
assert.equal(proof.registrationSha256, sha256(registrationBytes));
assert.equal(proof.formation, registration.formation);

const additions = proof.rows.map((row) => {
  const data = financials.cases.find(({ securityId }) => securityId === row.securityId);
  const source = sources.get(row.securityId);
  assert.ok(source && data && data.ticker === row.ticker);
  const { annuals, businessFacts, filing } = data.inputs;
  const latest = annuals.at(-1)!;
  assert.ok((latest.operatingIncome ?? 0) > 0 && (latest.netIncome ?? 0) > 0 && latest.periodEndDate === filing.periodEnd);
  assert.equal(latest.dilutedShares, row.dilutedShares / 1_000_000);
  const price = Number(row.formationClose);
  const marketCap = price * row.outstandingShares;
  assert.ok(Number.isFinite(marketCap) && marketCap >= 100_000_000_000);
  assert.ok(original.roster.every(({ issuerId, securityId }) => issuerId !== filing.cik && securityId !== row.securityId));
  const snapshot = { ticker: row.ticker, cik: filing.cik, exchange: source.exchange, sector: "", sic: filing.sic, businessFacts,
    price, priceAsOf: registration.formation, marketCap: marketCap / 1_000_000, annuals,
    cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0,
    lastFiling: { type: filing.form, date: filing.filed, periodEnd: filing.periodEnd, accessionNumber: filing.accession } };
  const evaluate = (history: AnnualFinancials[]) => evaluateValuationSnapshot({ ...snapshot, annuals: history }, Date.parse(registration.closeAt), "dated");
  const baseline = evaluate(annuals);
  assert.ok(baseline.route === "operating" && baseline.base.projection && baseline.base.valuation);
  for (const factor of [0.001, 0.25, 17, 100_000]) {
    const perturbed = annuals.map((period, index) => index === annuals.length - 1 ? period :
      { ...period, dilutedShares: period.dilutedShares * factor * (index + 1) });
    assert.deepEqual(evaluate(perturbed), baseline, `Earlier share count changes the price model for ${row.ticker}.`);
  }
  const intrinsic = projectFutureFairValue(baseline.basis, baseline.defaults.defaultLens, baseline.base.projection);
  const anchored = marketAnchoredFairValue(intrinsic, baseline.base.valuation.fairValue, price);
  assert.ok(fairValueHorizons.every((horizon) => intrinsic[horizon] !== null && anchored[horizon] !== null));
  return { roster: { securityId: row.securityId, issuerId: filing.cik, ticker: row.ticker, marketCap, formationClose: price },
    intrinsic: fairValueHorizons.map((horizon) => intrinsic[horizon]), anchored: fairValueHorizons.map((horizon) => anchored[horizon]) };
});
assert.equal(new Set(additions.map(({ roster }) => roster.issuerId)).size, additions.length);

const manifest = Buffer.from(encode({ schemaVersion: 1, role: "price-only-formation-extension", formation: original.formation, frozenAt,
  previousForecastSha256: registration.originalForecastSha256, registrationSha256: sha256(registrationBytes), formationProofSha256: sha256(proofBytes),
  unchangedForecasts: original.roster.length, additionalIssuers: additions.map(({ roster }) => roster.issuerId) }));
const roster = [...original.roster, ...additions.map((row) => row.roster)];
const capSlice = roster.filter(({ marketCap }) => marketCap >= 100_000_000_000);
const cap = capSlice.reduce((sum, row) => sum + row.marketCap, 0);
const bytes = Buffer.from(encode({ ...original, forecastedAt: frozenAt, formationSha256: sha256(manifest), roster,
  variants: [{ ...original.variants[0], estimates: [...original.variants[0].estimates, ...additions.map((row) => row.intrinsic)] }],
  marketAnchoredEstimates: [...original.marketAnchoredEstimates, ...additions.map((row) => row.anchored)],
  priceExtensionProofSha256: sha256(proofBytes) }));
writeFileSync(output + ".manifest.json", manifest, { flag: "wx", mode: 0o600 });
writeFileSync(output + ".proof.json", proofBytes, { flag: "wx", mode: 0o600 });
writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ frozenAt, forecastSha256: sha256(bytes), formationSha256: sha256(manifest),
  preserved: original.roster.length, expanded: roster.length, atLeast100B: capSlice.length, atLeast100BCap: cap,
  largestShare: Math.max(...capSlice.map(({ marketCap }) => marketCap)) / cap }));
