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
