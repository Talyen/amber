import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computePortfolioThesisSummary,
  computeThesisDrift,
  type PresetValuationEntry,
  type SavedValuationPreset,
} from "../src/lib/valuation-presets.ts";
import {
  computePortfolioStress,
  computeSbcDilutionAttribution,
  type StressHoldingInput,
} from "../src/lib/portfolio-stress.ts";
import { renderWatchlistDigestHtml } from "../src/lib/alert-email.ts";

function makeEntry(overrides: Partial<PresetValuationEntry> = {}): PresetValuationEntry {
  return {
    ticker: "ACME",
    revenueCagr: 11,
    scenarioBasis: {
      price: 100,
      dilutedShares: 100,
      netCash: 1_000,
      revenue: 3_000,
      trueFcfMargin: 21,
      operatingMargin: 24,
      netMargin: 18,
      equityLensOnly: false,
    },
    ...overrides,
  };
}

describe("Thesis vs. Reality Drift Tracking", () => {
  it("flags trailing actuals when growth or lens margin lags thesis assumptions", () => {
    const preset: SavedValuationPreset = {
      ticker: "ACME",
      lens: "fcf",
      revGrowth: 18,
      targetMargin: 26,
      exitMultiple: 22,
      updatedAt: "2026-11-25T00:00:00Z",
    };
    const drift = computeThesisDrift(preset, makeEntry());
    assert.ok(drift);
    assert.equal(drift.status, "trailing");
    assert.equal(drift.revGrowthGapPct, -7);
    assert.equal(drift.marginGapPct, -5);
    assert.match(drift.summary, /trails/);
  });

  it("classifies ahead and on_track theses accurately", () => {
    const aheadPreset: SavedValuationPreset = {
      ticker: "ACME",
      lens: "ebit",
      revGrowth: 6,
      targetMargin: 20,
      exitMultiple: 18,
      updatedAt: "2026-11-25T00:00:00Z",
    };
    const ahead = computeThesisDrift(aheadPreset, makeEntry());
    assert.equal(ahead?.status, "ahead");

    const onTrackPreset: SavedValuationPreset = {
      ticker: "ACME",
      lens: "pe",
      revGrowth: 10,
      targetMargin: 19,
      exitMultiple: 18,
      updatedAt: "2026-11-25T00:00:00Z",
    };
    const onTrack = computeThesisDrift(onTrackPreset, makeEntry());
    assert.equal(onTrack?.status, "on_track");
  });

  it("counts trailing holdings in computePortfolioThesisSummary", () => {
    const entry = makeEntry();
    const presets: Record<string, SavedValuationPreset> = {
      ACME: {
        ticker: "ACME",
        lens: "fcf",
        revGrowth: 20,
        targetMargin: 28,
        exitMultiple: 22,
        updatedAt: "2026-11-25T00:00:00Z",
      },
    };
    const summary = computePortfolioThesisSummary(
      [entry],
      new Map([["ACME", 1]]),
      presets
    );
    assert.equal(summary.trailingCount, 1);
    assert.equal(summary.driftByTicker.ACME?.status, "trailing");
  });

  it("renders Thesis Drift items in watchlist digest emails", () => {
    const html = renderWatchlistDigestHtml({
      dateLabel: "2026-11-26",
      siteUrl: "https://amber.finance",
      items: [
        {
          ticker: "ACME",
          kind: "Thesis Drift",
          date: "2026-11-26",
          headline: "ACME actuals trail your saved FCF thesis",
          detail: "11.0% rev CAGR trails 18.0% thesis (-7.0 pts)",
        },
      ],
    });
    assert.match(html, /Thesis Drift/);
    assert.match(html, /ACME actuals trail/);
  });
});

describe("Portfolio Stress Test & SBC Attribution", () => {
  const holdings: StressHoldingInput[] = [
    {
      ticker: "GROW",
      name: "Growth Co",
      impliedCagr: 22,
      sbcPctRevenue: 16,
      netDilutionCagr: 3.2,
      scenarioBasis: makeEntry({ ticker: "GROW" }).scenarioBasis,
    },
    {
      ticker: "CASH",
      name: "Cash Machine",
      impliedCagr: 8,
      sbcPctRevenue: 2,
      netDilutionCagr: -2.5,
      scenarioBasis: makeEntry({ ticker: "CASH" }).scenarioBasis,
    },
  ];
  const weights = new Map([
    ["GROW", 0.6],
    ["CASH", 0.4],
  ]);
  const presets: Record<string, SavedValuationPreset> = {
    GROW: {
      ticker: "GROW",
      lens: "fcf",
      revGrowth: 18,
      targetMargin: 25,
      exitMultiple: 24,
      updatedAt: "2026-11-25T00:00:00Z",
    },
  };

  it("returns neutral impact at zero stress and lowers IRR under compression", () => {
    const base = computePortfolioStress(holdings, weights, presets, {
      multipleCompressionPct: 0,
      growthHaircutPts: 0,
      topPositionDrawdownPct: 0,
    });
    assert.equal(base.estimatedDrawdownPct, 0);
    assert.equal(base.topHoldingTicker, "GROW");
    assert.equal(base.thesisIrrDeltaPct, 0);

    const shocked = computePortfolioStress(holdings, weights, presets, {
      multipleCompressionPct: -20,
      growthHaircutPts: 4,
      topPositionDrawdownPct: -25,
    });
    assert.ok(shocked.estimatedDrawdownPct < -20);
    assert.ok(
      shocked.stressedThesisIrrPct !== null &&
        base.baseThesisIrrPct !== null &&
        shocked.stressedThesisIrrPct < base.baseThesisIrrPct
    );
  });

  it("applies a growth haircut even to a thesis already projecting a 10% decline", () => {
    const declining = { GROW: { ...presets.GROW, revGrowth: -10 } };
    const stressed = computePortfolioStress(holdings, weights, declining, {
      growthHaircutPts: 5, multipleCompressionPct: 0, topPositionDrawdownPct: 0,
    });
    assert.ok(stressed.thesisIrrDeltaPct !== null && stressed.thesisIrrDeltaPct < 0);
  });

  it("retains the unrounded stress impact for dollar portfolios", () => {
    const stress = computePortfolioStress(holdings, new Map([["GROW", 0.502], ["CASH", 0.498]]), {}, {
      growthHaircutPts: 0, multipleCompressionPct: 0, topPositionDrawdownPct: -5,
    });
    assert.equal(Math.round(stress.estimatedDrawdownPct / 100 * 1_000_000), -25_100);
  });

  it("preserves fractional thesis coverage for a small holding", () => {
    const summary = computePortfolioThesisSummary(holdings, new Map([["GROW", 0.003], ["CASH", 0.997]]), presets);
    assert.equal(summary.coveredWeightPct, 0.3);
  });

  it("attributes weighted SBC drag and ranks top contributors first", () => {
    const rows = computeSbcDilutionAttribution(holdings, weights);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].ticker, "GROW");
    assert.ok(rows[0].shareOfPortfolioSbcPct > 90);
    assert.equal(rows[0].shareOfPortfolioSbcPct + rows[1].shareOfPortfolioSbcPct, 100);
  });
});

it("computes SBC contribution shares before rounding display points", () => {
  const holding = {
    ticker: "ACME", name: "Acme", impliedCagr: null, netDilutionCagr: 0,
    scenarioBasis: makeEntry().scenarioBasis, sbcPctRevenue: 0.004,
  };
  const [row] = computeSbcDilutionAttribution([holding], new Map([["ACME", 1]]));
  assert.equal(row.shareOfPortfolioSbcPct, 100);
});

import { readFileSync } from "node:fs";
import { buildSearchIndexEntry, toPortfolioEntry, toSearchIndexEntry } from "../src/data/search-index.ts";
import { computeScenarioProjection, getScenarioDefaults, type CompanySnapshot } from "../src/lib/finance.ts";
import {
  evaluateValuationTriggers,
  isMeaningfulThesisChange,
  MAX_THESIS_NOTE_LENGTH,
  normalizeValuationPresetInput,
} from "../src/lib/valuation-presets.ts";

describe("Valuation presets, triggers, and studio parity", () => {
  it("normalizes valid valuation assumptions and rejects out-of-range or coerced inputs", () => {
    const valid = normalizeValuationPresetInput({
      ticker: " nvda ", lens: "ebit", revGrowth: 18.24, targetMargin: 42.66, exitMultiple: 24.5,
      thesisNote: "  AI datacenter   compounding  ",
    });
    assert.deepEqual(valid, {
      ticker: "NVDA", lens: "ebit", revGrowth: 18.2, targetMargin: 42.7, exitMultiple: 24.5,
      thesisNote: "AI datacenter compounding", isPublic: false,
    });
    assert.equal(normalizeValuationPresetInput(null), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "BAD TICKER", revGrowth: 10, targetMargin: 20, exitMultiple: 15 }), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "NVDA", revGrowth: 99, targetMargin: 20, exitMultiple: 15 }), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "NVDA", revGrowth: 10, targetMargin: 0, exitMultiple: 15 }), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "NVDA", revGrowth: 10, targetMargin: 20, exitMultiple: 100 }), null);
    assert.equal(normalizeValuationPresetInput({ ticker: "NVDA", revGrowth: 10, targetMargin: 20, exitMultiple: 15, thesisNote: "x".repeat(MAX_THESIS_NOTE_LENGTH + 1) }), null);

    const draft = { ticker: "NVDA", lens: "fcf", revGrowth: "0", targetMargin: "20", exitMultiple: "15" };
    assert.equal(normalizeValuationPresetInput(draft)?.revGrowth, 0);
    for (const revGrowth of [null, " ", false, [], [1]]) {
      assert.equal(normalizeValuationPresetInput({ ...draft, revGrowth }), null);
    }
    assert.equal(normalizeValuationPresetInput({ ...draft, targetMargin: true }), null);
    assert.equal(normalizeValuationPresetInput({ ...draft, exitMultiple: [15] }), null);

    const base = { ticker: "NVDA", lens: "fcf" as const, revGrowth: 18, targetMargin: 42, exitMultiple: 28, thesisNote: "Durable" };
    assert.equal(isMeaningfulThesisChange(null, base), true);
    assert.equal(isMeaningfulThesisChange(base, { ...base }), false);
    assert.equal(isMeaningfulThesisChange(base, { ...base, revGrowth: 20 }), true);
    assert.equal(isMeaningfulThesisChange(base, { ...base, thesisNote: "Updated" }), true);
  });

  it("weights returns only across covered capital and reopens alerts after 7 days", () => {
    const scenario = (ticker: string, price: number, exitMultiple: number) => ({
      holding: {
        ticker,
        scenarioBasis: { price, revenue: 1000, dilutedShares: 10, netCash: 0, trueFcfMargin: 10, netMargin: null, operatingMargin: null, equityLensOnly: false },
      },
      preset: { id: ticker, ticker, lens: "fcf" as const, revGrowth: 0, targetMargin: 10, exitMultiple, thesisNote: "Flat", updatedAt: "2026-11-01T00:00:00Z" },
    });
    const slow = scenario("SLOW", 100, 10);
    const fast = scenario("FAST", 50, 5);
    const missing = scenario("MISSING", 0, 5);

    const holdings = [slow.holding, fast.holding, missing.holding, scenario("OTHER", 50, 5).holding];
    const summary = computePortfolioThesisSummary(
      holdings,
      new Map([["SLOW", 0.15], ["FAST", 0.45], ["MISSING", 0.3], ["OTHER", 0.1]]),
      { SLOW: slow.preset, FAST: fast.preset, MISSING: missing.preset }
    );
    assert.equal(summary.coveredCount, 2);
    assert.equal(summary.coveredWeightPct, 60);
    assert.equal(summary.weightedIrrPct, 17.5);
    assert.equal(summary.byTicker.MISSING, undefined);

    const entries = new Map([slow, fast, missing].map(({ holding }) => [holding.ticker, holding]));
    const last = "2026-11-18T12:00:00Z";
    const boundary = Date.parse("2026-11-25T12:00:00Z");
    for (const lastValuationAlertAt of [last, new Date(last)]) {
      const presets = [slow.preset, missing.preset, { ...fast.preset, lastValuationAlertAt }];
      assert.deepEqual(evaluateValuationTriggers(presets, entries, 15, boundary - 1), []);
      const hits = evaluateValuationTriggers(presets, entries, 15, boundary);
      assert.deepEqual(hits.map(hit => hit.ticker), ["FAST"]);
      assert.ok(Math.abs(hits[0].irrPct - 20) < 1e-8);
    }
  });

  it("aligns Portfolio Stress base case with Studio and clamps extreme stress inputs", () => {
    const companies = JSON.parse(readFileSync(
      new URL("../src/data/generated/companies.json", import.meta.url), "utf8"
    )) as CompanySnapshot[];
    for (const ticker of ["MSFT", "JPM"]) {
      const company = companies.find((entry) => entry.ticker === ticker)!;
      const indexEntry = buildSearchIndexEntry(company, Date.parse(`${company.priceAsOf}T21:00:00Z`));
      const holding = toPortfolioEntry(indexEntry);
      assert.equal("lastFilingDate" in holding, false);
      assert.equal("baseScenario" in toSearchIndexEntry(indexEntry), false);
      const { defaultLens: lens, revGrowth, byLens } = getScenarioDefaults(company, holding.scenarioBasis);
      const studio = computeScenarioProjection(holding.scenarioBasis, {
        lens, revGrowth, targetMargin: byLens[lens].margin, exitMultiple: byLens[lens].multiple,
      })!;
      const weights = new Map([[ticker, 1]]);
      const neutral = { multipleCompressionPct: 0, growthHaircutPts: 0, topPositionDrawdownPct: 0 };
      const base = computePortfolioStress([holding], weights, {}, neutral);
      assert.equal(base.irrSource, "base");
      assert.equal(base.stressedModelIrrPct, Number(studio.irrPct!.toFixed(1)));
      const shocked = computePortfolioStress([holding], weights, {}, { ...neutral, topPositionDrawdownPct: -20 });
      assert.equal(shocked.estimatedDrawdownPct, -20);
      assert.ok(shocked.modelIrrDeltaPct != null && shocked.modelIrrDeltaPct < 0);
    }

    const stressHolding: StressHoldingInput = {
      ticker: "HI", name: "High", impliedCagr: 25, sbcPctRevenue: 0, netDilutionCagr: 0,
      scenarioBasis: { price: 100, dilutedShares: 10, netCash: 0, revenue: 100, trueFcfMargin: 20, operatingMargin: 25, netMargin: 20, equityLensOnly: false },
    };
    const extreme = computePortfolioStress([stressHolding], new Map([["HI", 1]]), {}, {
      multipleCompressionPct: -99, growthHaircutPts: 50, topPositionDrawdownPct: -99,
    });
    const clamped = computePortfolioStress([stressHolding], new Map([["HI", 1]]), {}, {
      multipleCompressionPct: -50, growthHaircutPts: 15, topPositionDrawdownPct: -60,
    });
    assert.equal(extreme.estimatedDrawdownPct, clamped.estimatedDrawdownPct);
    const floored = computePortfolioStress([stressHolding], new Map([["HI", 1]]), {}, {
      multipleCompressionPct: -50, growthHaircutPts: 15, topPositionDrawdownPct: 0,
    });
    assert.equal(floored.estimatedDrawdownPct, -85);
    const zeroSbc = computeSbcDilutionAttribution([stressHolding], new Map([["HI", 1]]));
    assert.equal(Number.isNaN(zeroSbc[0].shareOfPortfolioSbcPct), false);
    assert.equal(zeroSbc[0].shareOfPortfolioSbcPct, 0);
  });
});
