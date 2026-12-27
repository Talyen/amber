import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computePortfolioThesisSummary,
  evaluateValuationTriggers,
  MAX_THESIS_NOTE_LENGTH,
  normalizeValuationPresetInput,
} from "../src/lib/valuation-presets.ts";
import { buildCompareCompanyHistory, indexCompareHistory } from "../src/lib/compare-history.ts";
import { readExploreLink, writeExploreLink } from "../src/lib/explore-link.ts";

describe("Valuation presets validation", () => {
  it("normalizes valid valuation assumptions and rejects out-of-range inputs", () => {
    const valid = normalizeValuationPresetInput({
      ticker: " nvda ",
      lens: "ebit",
      revGrowth: 18.24,
      targetMargin: 42.66,
      exitMultiple: 24.5,
      thesisNote: "  AI datacenter   compounding  ",
    });
    assert.deepEqual(valid, {
      ticker: "NVDA",
      lens: "ebit",
      revGrowth: 18.2,
      targetMargin: 42.7,
      exitMultiple: 24.5,
      thesisNote: "AI datacenter compounding",
      isPublic: false,
    });

    assert.equal(normalizeValuationPresetInput(null), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "BAD TICKER", revGrowth: 10, targetMargin: 20, exitMultiple: 15 }), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "NVDA", revGrowth: 99, targetMargin: 20, exitMultiple: 15 }), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "NVDA", revGrowth: 10, targetMargin: 0, exitMultiple: 15 }), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "NVDA", revGrowth: 10, targetMargin: 20, exitMultiple: 100 }), null);
    assert.equal(
      normalizeValuationPresetInput({
        ticker: "NVDA",
        revGrowth: 10,
        targetMargin: 20,
        exitMultiple: 15,
        thesisNote: "x".repeat(MAX_THESIS_NOTE_LENGTH + 1),
      }),
      null
    );
  });

  it("accepts numeric strings without coercing blank or non-numeric values into assumptions", () => {
    const draft = { ticker: "NVDA", lens: "fcf", revGrowth: "0", targetMargin: "20", exitMultiple: "15" };
    assert.equal(normalizeValuationPresetInput(draft)?.revGrowth, 0);
    for (const revGrowth of [null, " ", false, [], [1]]) {
      assert.equal(normalizeValuationPresetInput({ ...draft, revGrowth }), null);
    }
    assert.equal(normalizeValuationPresetInput({ ...draft, targetMargin: true }), null);
    assert.equal(normalizeValuationPresetInput({ ...draft, exitMultiple: [15] }), null);
  });
});

describe("Saved scenarios and alerts", () => {
  // Flat $10 annual cash flow per share and resale at cost give exact yields
  // of 10% at $100 (10x exit) and 20% at $50 (5x exit).
  function scenario(ticker: string, price: number, exitMultiple: number) {
    const scenarioBasis = {
      price, revenue: 1000, dilutedShares: 10, netCash: 0, trueFcfMargin: 10,
      netMargin: null, operatingMargin: null, equityLensOnly: false,
    };
    const preset = {
      id: ticker, ticker, lens: "fcf" as const, revGrowth: 0, targetMargin: 10,
      exitMultiple, thesisNote: "Flat cash flow", updatedAt: "2026-11-01T00:00:00Z",
    };
    return { holding: { ticker, scenarioBasis }, preset };
  }

  const slow = scenario("SLOW", 100, 10);
  const fast = scenario("FAST", 50, 5);
  const missing = scenario("MISSING", 0, 5);

  it("weights returns only across covered capital and leaves unknown returns blank", () => {
    const holdings = [slow.holding, fast.holding, missing.holding, scenario("OTHER", 50, 5).holding];
    const weights = new Map([["SLOW", 0.15], ["FAST", 0.45], ["MISSING", 0.3], ["OTHER", 0.1]]);
    const summary = computePortfolioThesisSummary(holdings, weights, {
      SLOW: slow.preset, FAST: fast.preset, MISSING: missing.preset,
    });
    assert.equal(summary.coveredCount, 2);
    assert.equal(summary.totalAllocatedCount, 4);
    assert.equal(summary.coveredWeightPct, 60);
    assert.equal(summary.weightedIrrPct, 17.5);
    assert.equal(summary.byTicker.SLOW.thesisNote, "Flat cash flow");
    assert.equal(summary.byTicker.MISSING, undefined);
    assert.equal(summary.byTicker.OTHER, undefined);

    const empty = computePortfolioThesisSummary(holdings, new Map([["FAST", 0], ["MISSING", 1]]),
      { FAST: fast.preset, MISSING: missing.preset });
    assert.equal(empty.totalAllocatedCount, 1);
    assert.equal(empty.coveredWeightPct, 0);
    assert.equal(empty.weightedIrrPct, null);
    assert.equal(empty.weightedUpsidePct, null);
  });

  it("alerts at or above the selected floor and reopens exactly seven days after delivery", () => {
    const entries = new Map([slow, fast, missing].map(({ holding }) => [holding.ticker, holding]));
    const last = "2026-11-18T12:00:00Z";
    const boundary = Date.parse("2026-11-25T12:00:00Z");
    for (const lastValuationAlertAt of [last, new Date(last)]) {
      const presets = [slow.preset, missing.preset, { ...fast.preset, lastValuationAlertAt }];
      assert.deepEqual(evaluateValuationTriggers(presets, entries, 15, boundary - 1), []);
      const hits = evaluateValuationTriggers(presets, entries, 15, boundary);
      assert.deepEqual(hits.map(hit => hit.ticker), ["FAST"]);
      assert.ok(Math.abs(hits[0].irrPct - 20) < 1e-8);
      assert.deepEqual(evaluateValuationTriggers(presets, entries, hits[0].irrPct, boundary), hits);
    }
  });
});

describe("Compare history builder", () => {
  it("keeps the latest five fiscal years and withholds misleading margin comparisons", () => {
    const annuals = ["FY20", "FY21", "FY22", "FY23", "FY24", "FY25", "TTM"].map(fiscalYear => ({
      fiscalYear, revenue: fiscalYear === "FY24" ? 0 : 300, dilutedShares: 10,
      operatingCashFlow: 100, capex: 20, sbc: 10, buybacks: 0,
    }));
    const company = { ticker: "TEST", name: "Example", sector: "Technology", annuals };
    const { points } = buildCompareCompanyHistory(company);
    assert.deepEqual(points.map(p => p.fiscalYear), ["FY21", "FY22", "FY23", "FY24", "FY25"]);
    assert.equal(points[3].trueFcfMargin, null);
    assert.equal(points[3].sbcPctRevenue, null);
    assert.equal(points[4].trueFcfMargin, 23.3);
    assert.equal(points[4].sbcPctRevenue, 3.3);
    const bank = buildCompareCompanyHistory({ ...company, sic: 6021 });
    assert.ok(bank.points.every(p => p.trueFcfMargin === null));
    assert.equal(bank.points.at(-1)?.sbcPctRevenue, 3.3);
  });

  it("indexes each series from its first positive value and skips missing share counts", () => {
    const points = [
      { fiscalYear: "FY22", revenue: 0, dilutedShares: 10 },
      { fiscalYear: "FY23", revenue: 50, dilutedShares: 0 },
      { fiscalYear: "FY24", revenue: 125, dilutedShares: 8 },
    ].map((point) => ({ ...point, trueFcfMargin: 0, sbcPctRevenue: 0 }));

    assert.deepEqual(indexCompareHistory(points, "revenue"), [
      { fiscalYear: "FY23", value: 100 },
      { fiscalYear: "FY24", value: 250 },
    ]);
    assert.deepEqual(indexCompareHistory(points, "dilutedShares"), [
      { fiscalYear: "FY22", value: 100 },
      { fiscalYear: "FY24", value: 80 },
    ]);
    assert.deepEqual(indexCompareHistory(points.slice(0, 1), "revenue"), []);
  });
});

describe("Composable explore screener links", () => {
  it("round-trips the minimum market cap filter alongside other screener inputs", () => {
    const params = new URLSearchParams();
    writeExploreLink(
      params,
      {
        sector: "Cloud & Software",
        sortKey: "trueFcfMargin",
        sortDir: "desc",
        fcf: "20",
        sbc: "8",
        imp: "12",
        dil: "0",
        cap: "25",
      },
      null,
      null
    );
    assert.equal(params.get("cap"), "25");

    const parsed = readExploreLink(
      params,
      null,
      [],
      ["All", "Cloud & Software"],
      () => ["marketCap", "trueFcfMargin", "sbcPctRevenue", "netDilutionCagr", "impliedCagr"]
    );
    assert.equal(parsed.cap, "25");
    assert.equal(parsed.fcf, "20");
    assert.equal(parsed.sbc, "8");
    assert.equal(parsed.sector, "Cloud & Software");
  });
});
