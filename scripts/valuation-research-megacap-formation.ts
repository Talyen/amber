import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateValuationSnapshot, type AnnualFinancials } from "../src/lib/finance.ts";
import { parseOriginalFilings } from "./valuation-research-actuals.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { fairValueHorizons, marketAnchoredFairValue, projectFutureFairValue } from "./valuation-research-future-fair-value.ts";
import {
  companyFactsAtDecision, datedResearchBusinessFacts, flowTags, reconstructSecFinancials, reportedMonth,
  type SecFact, type SecSubmission,
} from "./valuation-research-sec.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";

const [source, ...extra] = process.argv.slice(2);
assert.ok(source && !extra.length, "Supply the original formation source directory.");
const prep = fileURLToPath(new URL("./valuation-research-megacap-filings.py", import.meta.url));
const registryBytes = readFileSync(new URL("../research/valuation/fair-value-megacap-formation-registration.json", import.meta.url));
type RecordPin = { file: string; period: string; accession: string; mode: "annual" | "quarter" };
const registry = JSON.parse(registryBytes.toString()) as {
  date: string; closeAt: string; previousForecastSha256: string; previousChallengerSha256: string; sources: Record<string, string>;
  companies: { cik: string; ticker: string; name: string; securityId: string; sic: number;
    secondClass?: string; forms: RecordPin[]; catalogs: string[] }[];
};
const decision = { date: registry.date, closeAt: registry.closeAt };
const checked = (file: string) => {
  const path = join(source, file);
  assert.equal(sha256(readFileSync(path)), registry.sources[file], file);
  return path;
};
for (const file of ["spy-sept.xml", "ivv-sept.xml"]) checked(file);
const marks = JSON.parse(execFileSync("python3", ["-B", prep, "--marks", source,
  ...registry.companies.flatMap((company) => [company.securityId, ...(company.secondClass ? [company.secondClass] : [])])]).toString()) as Record<string, number>;

type Evidence = { additions: { field: "capex" | "dilutedShares"; start: string; end: string; value: number }[];
  shares: Record<string, [string, number]> };
type Shape = (number | null)[][];
const former = JSON.parse(readFileSync(checked("former-forecast.json"), "utf8")) as {
  roster: { marketCap: number; issuerId: string; formationClose: number }[];
  variants: { estimates: Shape }[]; marketAnchoredEstimates: Shape;
};
const prior = JSON.parse(readFileSync(checked("former-calibrated.json"), "utf8")) as
  { model: { annualGrowth: number; valuationWeight: number; growthWeight: number }; forecasts: { issuerId: string }[] };
assert.equal(sha256(readFileSync(join(source, "former-forecast.json"))), registry.previousForecastSha256);
assert.equal(sha256(readFileSync(join(source, "former-calibrated.json"))), registry.previousChallengerSha256);
assert.deepEqual([prior.model.annualGrowth, prior.model.valuationWeight, prior.model.growthWeight], [0.10, 0.10, 0]);

const capWeightedPrior = former.roster.flatMap(({ issuerId, marketCap }, i) => {
  if (!prior.forecasts.some((row) => row.issuerId === issuerId)) return [];
  const intrinsic = former.variants[0].estimates[i][0];
  const anchor = former.marketAnchoredEstimates[i][0];
  assert.ok(intrinsic && anchor && intrinsic > 0 && anchor > 0);
  return [{ marketCap, premium: Math.log(intrinsic / anchor) }];
});
assert.equal(capWeightedPrior.length, prior.forecasts.length);
const center = capWeightedPrior.reduce((sum, row) => sum + row.marketCap * row.premium, 0) /
  capWeightedPrior.reduce((sum, row) => sum + row.marketCap, 0);

const cases = registry.companies.map((company) => {
  const { cik, ticker, name, securityId, sic, secondClass } = company;
  const catalog = parseOriginalFilings(cik, company.catalogs.map((file) => ({ name: file, bytes: readFileSync(checked(file)) })));
  const headers = catalog.flatMap((entry): SecSubmission[] => {
    const publishedAt = entry.filed > entry.acceptedAt.slice(0, 10) ? entry.filed : undefined;
    if (entry.periodEnd < "2020-12-01" || !filingAvailableAt({ ...entry, publishedAt }, decision)) return [];
    const listed = company.forms.find(({ accession }) => accession === entry.accession);
    const annual = listed?.mode === "annual";
    // Only annuals in the registry and the latest interim plus the preceding year's like interim are used.
    const priorQ2 = entry.form === "10-Q" && company.forms.some(({ mode, period }) => mode === "quarter" &&
      Date.parse(period) - Date.parse(entry.periodEnd) >= 345 * 86_400_000 &&
      Date.parse(period) - Date.parse(entry.periodEnd) <= 385 * 86_400_000);
    if (!listed && !priorQ2) return [];
    if (listed) assert.equal(listed.period, entry.periodEnd);
    assert.equal(entry.form, annual ? "10-K" : "10-Q");
    return [{ ...entry, publishedAt, archive: entry.source, cik, name, sic, fiscalPeriod: annual ? "FY" : "Q2",
      fiscalYear: Number(entry.periodEnd.slice(0, 4)) }];
  });
  const latest = headers[0];
  const latestPin = company.forms.find(({ mode }) => mode === "quarter")!;
  assert.equal(latest.accession, latestPin.accession);
  assert.equal(headers.length, company.forms.length + 1);
  const raw = companyFactsAtDecision(checked(cik + "-facts.gz"), cik, headers, decision, "fiscal-date-v2");
  assert.deepEqual(raw.filings.map(({ periodEnd, accession }) => [periodEnd, accession]),
    headers.map(({ periodEnd, accession }) => [periodEnd, accession]));
  const statements = company.forms.map((form) => {
    const filing = headers.find(({ accession }) => accession === form.accession)!;
    const proof = JSON.parse(execFileSync("python3", ["-B", prep, checked(form.file), cik, form.period, form.mode]).toString()) as Evidence;
    return { form, filing, proof };
  });
  const facts = statements.flatMap(({ filing, proof }) => proof.additions.map(({ field, start, end, value }): SecFact => ({
    accession: filing.accession, acceptedAt: filing.acceptedAt!, filedAt: filing.publishedAt ?? filing.acceptedAt!,
    tag: field === "capex" ? "PaymentsToAcquirePropertyPlantAndEquipmentAndIntangibleAssets" : flowTags.dilutedShares[0],
    taxonomy: "us-gaap", unit: field === "capex" ? "USD" : "shares", monthEnd: reportedMonth(end), start, end, value,
    quarters: filing.form === "10-K" ? 4 : field === "capex" ? 2 : 1,
  })));
  const financials = reconstructSecFinancials([...raw.facts, ...facts], headers);
  assert.ok(financials && financials.annuals.length === 4, ticker);
  const latestAnnual = financials.annuals.at(-1)!;
  assert.equal(latestAnnual.periodEndDate, latest.periodEnd);
  assert.ok(latestAnnual.operatingIncome! > 0 && latestAnnual.netIncome! > 0 && latestAnnual.totalDebt != null && latestAnnual.cashAndEquiv != null);
  const { shares } = statements.find(({ form }) => form.mode === "quarter")!.proof;
  for (const [day, value] of Object.values(shares)) assert.ok(day >= latest.periodEnd && day <= latest.filed && value > 0);
  const price = marks[securityId];
  const outstandingShares = Object.values(shares).reduce((sum, [, count]) => sum + count, 0);
  const marketCap = price * outstandingShares + (secondClass ? (marks[secondClass] - price) * shares.CapitalClassCMember[1] : 0);
  assert.ok(marketCap > 100_000_000_000 && latestAnnual.dilutedShares * 1e6 / outstandingShares >= 2 / 3 &&
    latestAnnual.dilutedShares * 1e6 / outstandingShares <= 1.5);
  const snapshot = { ticker, cik, exchange: "NASDAQ" as const, sector: "", sic, businessFacts: datedResearchBusinessFacts(financials),
    price, priceAsOf: decision.date, marketCap: marketCap / 1e6, lastFiling: { type: "10-Q" as const, date: latest.filed, periodEnd: latest.periodEnd },
    annuals: financials.annuals, cashAndEquiv: latestAnnual.cashAndEquiv, totalDebt: latestAnnual.totalDebt };
  const estimates = (annuals: AnnualFinancials[]) => {
    const result = evaluateValuationSnapshot({ ...snapshot, annuals }, Date.parse(decision.closeAt), "dated");
    assert.ok(result.route === "operating" && result.base.projection && result.base.valuation);
    const intrinsic = projectFutureFairValue(result.basis, result.defaults.defaultLens, result.base.projection);
    const anchor = marketAnchoredFairValue(intrinsic, result.base.valuation.fairValue, price);
    assert.ok(fairValueHorizons.every((h) => intrinsic[h] && anchor[h]));
    return { todayDcf: result.base.valuation.fairValue, intrinsic, anchor };
  };
  const { todayDcf, intrinsic, anchor } = estimates(snapshot.annuals);
  for (const factor of [0.1, 20]) {
    assert.deepEqual(estimates(snapshot.annuals.map((row, i) => i === snapshot.annuals.length - 1 ? row :
      { ...row, dilutedShares: row.dilutedShares * factor })), { todayDcf, intrinsic, anchor });
  }
  const calibrated = Object.fromEntries(fairValueHorizons.map((h) => [h, price * (1 + prior.model.annualGrowth) ** h *
    Math.exp(prior.model.valuationWeight * (Math.log(intrinsic[3]! / anchor[3]!) - center))]));
  return { ticker, issuerId: cik, securityId, formationClose: price, marketCap, shares, latestDilutedShares: latestAnnual.dilutedShares * 1e6,
    todayDcf, intrinsic, anchor, calibrated, filing: latest.accession };
});
console.log(JSON.stringify({ role: "megacap-formation-price-forecasts", registrySha256: sha256(registryBytes),
  formation: decision.date, previousForecastSha256: registry.previousForecastSha256, marketPremiumCenter: center, cases }, null, 2));
