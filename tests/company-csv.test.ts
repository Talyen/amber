import assert from "node:assert/strict";
import test from "node:test";
import { COMPANY_CSV_FIELDS, formatCompanyCsv, getCompanyCsvField } from "../src/lib/company-csv.ts";
import type { PublicCompanyPayload } from "../src/lib/agentic-data.ts";

const samplePayload: PublicCompanyPayload = {
  ticker: "NVDA",
  name: "NVIDIA, Inc.",
  exchange: "NASDAQ",
  sector: "Semiconductors",
  sector_slug: "semiconductors",
  cik: "0001045810",
  price_usd: 140.5,
  price_as_of: "2026-12-12",
  market_cap_m: 3400000,
  enterprise_value_m: 3380000,
  cash_and_equiv_m: 35000,
  total_debt_m: 15000,
  net_cash_m: 20000,
  latest_period: "TTM Q3 FY27",
  last_filing: { type: "10-Q", date: "2026-11-20", accession_number: "0001045810-26-000100" },
  metrics: {
    revenue_m: 130000,
    reported_fcf_m: 65000,
    sbc_m: 4500,
    sbc_pct_revenue: 3.46,
    true_fcf_m: 60500,
    true_fcf_margin_pct: 46.54,
    diluted_shares_m: 24500,
    net_dilution_4y_cagr_pct: -0.8,
    implied_10y_revenue_cagr_pct: 14.2,
    reverse_dcf: null,
  },
  recent_filing_diffs: [],
  recent_insider_buys: [],
  urls: {
    overview: "https://amberstocks.com/t/NVDA",
    sbc_and_true_fcf: "https://amberstocks.com/t/NVDA/sbc",
    valuation: "https://amberstocks.com/t/NVDA/valuation",
    filings: "https://amberstocks.com/t/NVDA/filings",
    rss: "https://amberstocks.com/t/NVDA/feed.xml",
    embed_sankey: null,
    embed_true_fcf: null,
  },
  attribution: "Source: Amber",
  officialValuation: {
    status: "valued",
    ticker: "NVDA",
    issuerId: "0001045810",
    securityId: "NVDA",
    valuationDate: "2026-12-01",
    filingPeriodEnd: "2026-10-25",
    method: "cappedBlend",
    modelVersion: "operating-v1",
    currency: "USD",
    fairValue: 152.25,
    entryCeiling: 129.41,
    fiveYearTarget: 245.1,
    hurdleRate: 0.1,
    comparison: { price: 140.5, date: "2026-12-12", discount: 0.0772, upside: 0.0836 },
  } as PublicCompanyPayload["officialValuation"],
};

test("formatCompanyCsv outputs header and properly escaped row", () => {
  const csv = formatCompanyCsv(samplePayload);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], COMPANY_CSV_FIELDS.join(","));
  assert.ok(lines[1].startsWith('NVDA,"NVIDIA, Inc.",Semiconductors,140.5,2026-12-12,'));
  assert.ok(lines[1].includes(",152.25,245.1,2026-12-01,"));
});

test("getCompanyCsvField returns scalar value or rejects unknown field", () => {
  const ok = getCompanyCsvField(samplePayload, "fair_value_usd");
  assert.deepEqual(ok, { ok: true, value: "152.25\n" });
  const bad = getCompanyCsvField(samplePayload, "not_a_real_field");
  assert.deepEqual(bad, { ok: false });
});

test("a single field leaves missing values blank and quotes commas for spreadsheet imports", () => {
  const recentListing = { ...samplePayload, metrics: { ...samplePayload.metrics, net_dilution_4y_cagr_pct: null } };
  assert.deepEqual(getCompanyCsvField(recentListing, "net_dilution_4y_cagr_pct"), { ok: true, value: "\n" });
  assert.deepEqual(getCompanyCsvField(samplePayload, "name"), { ok: true, value: "NVIDIA, Inc.\n" });
  assert.deepEqual(getCompanyCsvField(samplePayload, "name", { quoted: true }), { ok: true, value: '"NVIDIA, Inc."\n' });
});
