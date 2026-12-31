import assert from "node:assert/strict";
import { test } from "node:test";
import { officialValuation } from "../src/lib/official-valuation.ts";
import { getOfficialValuation, getValuationLookups } from "../src/lib/official-valuation-reader.ts";
import { getOperatingCompanyShadow } from "../src/lib/operating-valuation/company-shadow.ts";
import { buildPublicCompanyPayload, formatCompanyMarkdown } from "../src/lib/agentic-data.ts";
import { applyOperatingCompanyValuation, buildSearchIndexEntry, toPortfolioEntry } from "../src/data/search-index.ts";
import companies from "../src/data/generated/companies.json" with { type: "json" };
import type { CompanySnapshot } from "../src/lib/finance.ts";

test("published company, screener and portfolio use one dated valuation", () => {
  const company = (companies as unknown as CompanySnapshot[]).find((item) => item.ticker === "NVDA");
  assert.ok(company);
  const operating = getOperatingCompanyShadow(company.ticker, company.cik);
  assert.ok(operating && operating.status === "valued");
  const official = officialValuation(company.ticker, company.cik, operating);
  assert.equal(official.status, "valued");
  const fiveYear = operating.targets.find((item) => item.years === 5)!;
  assert.equal(official.fairValue, fiveYear.currentEquivalentUsdPerShare);
  assert.equal(official.fiveYearTarget, fiveYear.futureUsdPerShare);
  assert.equal(official.entryCeiling, fiveYear.entryCeilingUsdPerShare);
  assert.equal(official.securityId, operating.securityId);
  assert.equal(official.comparison.price, operating.formationPriceUsdPerShare);
  assert.equal(official.comparison.date, official.valuationDate);
  assert.equal(official.comparison.discount, 1 - official.comparison.price / official.fairValue);
  assert.equal(official.comparison.upside, official.fairValue / official.comparison.price - 1);
  const index = applyOperatingCompanyValuation(buildSearchIndexEntry(company, Date.now()), operating);
  assert.deepEqual(index.officialValuation, official);
  assert.deepEqual(toPortfolioEntry(index).officialValuation, {
    status: official.status, fairValue: official.fairValue, valuationDate: official.valuationDate,
    comparison: { price: official.comparison.price, upside: official.comparison.upside },
  });
  assert.deepEqual(buildPublicCompanyPayload(company, [], operating).officialValuation, official);
  assert.deepEqual(officialValuation(company.ticker, company.cik), {
    status: "unavailable", ticker: company.ticker, issuerId: company.cik.padStart(10, "0"),
    securityId: null, reason: "No published valuation for this share class.",
  });
});

test("a material acquisition is disclosed in the public payload and Markdown", async () => {
  const company = (companies as unknown as CompanySnapshot[]).find((item) => item.ticker === "AAPL")!;
  const operating = (await getValuationLookups()).operating("AAPL", company.cik)!;
  const disclosure = /includes a large acquisition/;
  assert.doesNotMatch(formatCompanyMarkdown(buildPublicCompanyPayload(company, [], operating)), disclosure);
  const materialAcquisition = { from: "2025-09-27", through: "2026-09-26" };
  const payload = buildPublicCompanyPayload(company, [], { ...operating, materialAcquisition });
  assert.equal(payload.officialValuation.status, "valued");
  assert.deepEqual(payload.officialValuation.materialAcquisition, materialAcquisition);
  assert.match(formatCompanyMarkdown(payload), disclosure);
  const measured = buildPublicCompanyPayload(company, [], {
    ...operating, materialAcquisition: { ...materialAcquisition, proFormaGrowth: 0.162 } });
  assert.match(formatCompanyMarkdown(measured), /uses 16\.2% growth, which leaves out the purchased sales/);
});

test("bank records keep specific source-quality reasons and security identity", async () => {
  const unavailable = await getOfficialValuation("JPM", "19617");
  assert.equal(unavailable.status, "unavailable");
  assert.match(unavailable.reason, /preferred stock and intangible/);
  assert.equal(unavailable.securityId, "NYSE:JPM");
  assert.equal((await getOfficialValuation("JPM", "9999999999")).status, "unavailable");
  const bank = await getOfficialValuation("ZION", "109380");
  assert.equal(bank.status, "valued");
  assert.ok(bank.bank);
  assert.equal(bank.fairValue, bank.bank.presentValueOfTerminalPrice + bank.bank.presentValueOfDistributions);
});


test("one snapshot selects bank records before operating aliases and preserves model versions", async () => {
  const lookups = await getValuationLookups();
  assert.equal(lookups.operating("JPM", "19617"), undefined);
  assert.equal(lookups.operating("ZION", "109380"), undefined);
  const operating = lookups.official("AAPL", "320193");
  assert.equal(operating.status, "valued");
  assert.equal(operating.modelVersion, "operating-peer-universe-v1");
  assert.ok(operating.operating?.annualizedOperatingEarningsPerShare);
  const impliedMultiple = operating.fiveYearTarget / operating.operating.annualizedOperatingEarningsPerShare;
  assert.ok(Math.abs(operating.operating.annualizedOperatingEarningsPerShare * impliedMultiple - operating.fiveYearTarget) < 1e-10);
  const original = lookups.official("NVDA", "1045810");
  assert.equal(original.status, "valued");
  assert.equal(original.modelVersion, "operating-five-year-v1");
});


test("bundled coverage includes recovered database-only companies with issuer identity", () => {
  for (const [ticker, cik] of [["ASML", "0000937966"], ["SOFI", "0001818874"], ["ZION", "0000109380"]]) {
    const company = (companies as unknown as CompanySnapshot[]).find((item) => item.ticker === ticker);
    assert.ok(company);
    assert.equal(company.cik, cik);
    assert.ok(company.annuals.length > 0);
    assert.ok(company.lastFiling.accessionNumber);
  }
});

import { readFileSync } from "node:fs";
import publishedBook from "../src/data/generated/operating-valuation.json" with { type: "json" };
import { getRefreshedOperatingCompanyShadowLookup } from "../src/lib/operating-valuation/company-shadow.ts";
import { purchasedGrowth, type FormationCompany } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";
import { companyValuationEvidence } from "../src/lib/valuation-evidence.ts";

test("published operating estimates load in production without a database or preview directory", () => {
  const environment = process.env as Record<string, string | undefined>;
  const priorNodeEnv = environment.NODE_ENV;
  const priorDirectory = process.env.AMBER_OPERATING_PREVIEW_DIR;
  environment.NODE_ENV = "production";
  process.env.AMBER_OPERATING_PREVIEW_DIR = "/unused/production-preview";
  try {
    assert.ok(publishedBook.valued.length > 0);
    for (const expected of publishedBook.valued) {
      const actual = getOperatingCompanyShadow(expected.ticker.toLowerCase(), Number(expected.issuerId));
      assert.equal(actual?.status, "valued");
      assert.equal(actual.formationSession, publishedBook.formationSession);
      assert.deepEqual(actual.targets, expected.targets);
      assert.equal(getOperatingCompanyShadow(expected.ticker, "9999999999"), undefined);
    }
    assert.equal(getOperatingCompanyShadow("NVDA", null), undefined);
    assert.equal(getOperatingCompanyShadow("MISSING", 1045810), undefined);
  } finally {
    if (priorNodeEnv === undefined) delete environment.NODE_ENV;
    else environment.NODE_ENV = priorNodeEnv;
    if (priorDirectory === undefined) delete process.env.AMBER_OPERATING_PREVIEW_DIR;
    else process.env.AMBER_OPERATING_PREVIEW_DIR = priorDirectory;
  }
});

test("company valuation evidence matches research scenarios and refreshed operating sensitivities by identity", () => {
  const antOfficial = officialValuation("ANT", "2130357");
  const research = companyValuationEvidence("ANT", "2130357", antOfficial).researchValuation!;
  const model = JSON.parse(readFileSync("research/valuation/anthropic-compute.json", "utf8"));
  assert.equal(antOfficial.status, "unavailable");
  for (const s of research.scenarios) {
    const original = model.scenarios[s.name];
    assert.equal(s.fairValue, original.current_per_share);
    assert.equal(s.target, original.five_year_per_share);
    assert.equal(s.yearFiveRevenueUsdBillions, original.annuals[4].revenue);
  }
  assert.equal(companyValuationEvidence("ANT", "1", antOfficial).researchValuation, undefined);

  const shadow = getRefreshedOperatingCompanyShadowLookup()("TSM", "1046179");
  assert.ok(shadow?.status === "valued");
  const official = officialValuation("TSM", "1046179", shadow);
  assert.ok(official.status === "valued");
  assert.equal(companyValuationEvidence("TSM", "1046179", official).valuationSensitivity?.effects.length, 4);
  assert.equal(companyValuationEvidence("TSM", "1046179", { ...official, valuationDate: "2026-12-03" }).valuationSensitivity, undefined);

  const sensitivityEffects = [{ assumption: "10% lower closing price", changeUsdPerShare: -48 }];
  const refreshed = officialValuation("TSM", "1046179", { ...shadow, formationSession: "2026-12-03", sensitivityEffects });
  const refreshedSensitivity = companyValuationEvidence("TSM", "1046179", refreshed).valuationSensitivity;
  assert.equal(refreshedSensitivity?.asOf, "2026-12-03");
  assert.deepEqual(refreshedSensitivity?.effects, sensitivityEffects);
  assert.equal(companyValuationEvidence("TSM", "1", refreshed).valuationSensitivity, undefined);
});

test("purchased growth separates pro forma organic growth and avoids double-counting deal shares", () => {
  const mk = (proFormaLogGrowth?: number, logShareGrowth = 0): FormationCompany => ({
    securityId: "x", priceUsdPerShare: 10, capitalizationUsd: 100, forecastPeerContext: "periodic", proFormaLogGrowth,
    comparablePeriods: { current: { revenue: 200, operatingIncome: 20, days: 92 }, prior: { revenue: 100, operatingIncome: 10, days: 92 } },
    dilutedShareEvidence: { current: 1, prior: 1, logShareGrowth }, signals: { revenueGrowth: Math.log(2), marginGrowth: 0 },
  });
  assert.equal(purchasedGrowth(mk()), undefined);
  const cashDeal = purchasedGrowth(mk(0.1))!;
  assert.ok(Math.abs(cashDeal.sales - (Math.log(2) - 0.1)) < 1e-12);
  assert.equal(cashDeal.paidWithShares, 0);
  assert.equal(purchasedGrowth(mk(0.1, 0.2))!.paidWithShares, 0.2);
  assert.equal(purchasedGrowth(mk(0.1, 0.9))!.paidWithShares, purchasedGrowth(mk(0.1, 0.9))!.sales);
  assert.equal(purchasedGrowth(mk(0.1, -0.2))!.paidWithShares, 0);
  assert.deepEqual(purchasedGrowth(mk(0.9)), { sales: 0, paidWithShares: 0, revenueSignal: Math.log(2) });
});
