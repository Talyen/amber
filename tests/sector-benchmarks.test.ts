import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSectorDetail, buildSectorList, findSector, formatSectorMarkdown, summarizeSector, type SectorBenchmarkRow,
} from "../src/lib/sector-benchmarks.ts";

const row = (ticker: string, values: Partial<SectorBenchmarkRow> = {}): SectorBenchmarkRow => ({
  ticker, name: `${ticker} Inc.`, sector: "Semiconductors", marketCap: 1000, trueFcfMargin: 20, sbcPctRevenue: 5,
  netDilutionCagr: 0, impliedCagr: 10, priceAsOf: "2026-12-16", scenarioBasis: {}, ...values,
});

const rows = [
  row("NVDA", { marketCap: 4000, trueFcfMargin: 45, sbcPctRevenue: 4, impliedCagr: 22, netDilutionCagr: -0.4 }),
  row("AMD", { marketCap: 300, trueFcfMargin: 10, sbcPctRevenue: 6, impliedCagr: 18 }),
  row("INTC", { marketCap: 200, trueFcfMargin: -5, sbcPctRevenue: 3, impliedCagr: null, priceAsOf: "2026-12-15" }),
  row("JPM", { sector: "Banks", scenarioBasis: { equityLensOnly: true }, trueFcfMargin: 90 }),
];

test("sector medians use only comparable members and need three for margin medians", () => {
  const summary = summarizeSector("Semiconductors", rows);
  assert.deepEqual(summary.medians, { trueFcfMargin: 10, sbcPctRevenue: 4, netDilutionCagr: 0, impliedCagr: 20 });
  assert.equal(summary.priceAsOf, "2026-12-16");
  const banks = summarizeSector("Banks", rows);
  assert.equal(banks.medians.trueFcfMargin, null);
  assert.equal(banks.medians.sbcPctRevenue, null);
});

test("a company's gap to its sector median is given in percentage points", () => {
  const detail = buildSectorDetail(rows, "Semiconductors", "nvda");
  assert.ok("company_vs_median" in detail);
  assert.deepEqual(detail.company_vs_median, {
    ticker: "NVDA", true_fcf_margin_pts: 35, sbc_pct_revenue_pts: 0, net_dilution_4y_cagr_pts: -0.4, implied_10y_revenue_cagr_pts: 2,
  });
  assert.deepEqual(detail.members.map(m => m.ticker), ["NVDA", "AMD", "INTC"]);
  assert.match(formatSectorMarkdown(detail), /NVDA against the median[\s\S]+True FCF margin \+35\.0 pts/);
});

test("sectors are found by name or slug and listed largest first", () => {
  assert.equal(findSector(rows, "semiconductors"), "Semiconductors");
  assert.equal(findSector(rows, "  BANKS "), "Banks");
  assert.equal(findSector(rows, "retail"), null);
  assert.deepEqual(buildSectorList(rows).sectors.map(s => [s.sector_slug, s.companies]), [["semiconductors", 3], ["banks", 1]]);
});
