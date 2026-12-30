"use client";

import { useMemo, useState } from "react";
import { rangeProgressStyle } from "@/lib/range-progress";
import Link from "next/link";
import { RotateCcw, SlidersHorizontal } from "lucide-react";
import { formatAllocationPct, formatAnnualRate, formatPct } from "@/lib/finance";
import {
  computePortfolioStress,
  computeSbcDilutionAttribution,
  type PortfolioStressInputs,
  type StressHoldingInput,
} from "@/lib/portfolio-stress";
import type { SavedValuationPreset } from "@/lib/valuation-presets";

const STRESS_PRESETS: Array<{ label: string; inputs: PortfolioStressInputs }> = [
  {
    label: "Base",
    inputs: { multipleCompressionPct: 0, growthHaircutPts: 0, topPositionDrawdownPct: 0 },
  },
  {
    label: "Rate shock",
    inputs: { multipleCompressionPct: -15, growthHaircutPts: 2, topPositionDrawdownPct: 0 },
  },
  {
    label: "Recession",
    inputs: { multipleCompressionPct: -25, growthHaircutPts: 5, topPositionDrawdownPct: -20 },
  },
];

interface PortfolioStressPanelProps {
  holdings: StressHoldingInput[];
  normalizedWeights: ReadonlyMap<string, number>;
  savedPresets: Readonly<Record<string, SavedValuationPreset>>;
  inputMode: "weight" | "dollars";
  totalDollars: number;
}

export function PortfolioStressPanel({
  holdings,
  normalizedWeights,
  savedPresets,
  inputMode,
  totalDollars,
}: PortfolioStressPanelProps) {
  const [inputs, setInputs] = useState<PortfolioStressInputs>(STRESS_PRESETS[1].inputs);

  const stress = useMemo(
    () => computePortfolioStress(holdings, normalizedWeights, savedPresets, inputs),
    [holdings, normalizedWeights, savedPresets, inputs]
  );

  const attribution = useMemo(
    () => computeSbcDilutionAttribution(holdings, normalizedWeights),
    [holdings, normalizedWeights]
  );

  const isStressed =
    inputs.multipleCompressionPct !== 0 ||
    inputs.growthHaircutPts !== 0 ||
    inputs.topPositionDrawdownPct !== 0;

  const dollarImpact =
    inputMode === "dollars" && totalDollars > 0
      ? Math.round((totalDollars * stress.estimatedDrawdownPct) / 100)
      : null;

  return (
    <div className="mt-6 grid grid-cols-1 gap-5 lg:grid-cols-12">
      {/* Left: What-If Stress Test */}
      <section className="card p-5 lg:col-span-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <SlidersHorizontal className="h-4 w-4 text-[var(--text-muted)]" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              Stress test
            </h2>
          </div>
          <div className="flex items-center gap-1.5">
            {STRESS_PRESETS.map((preset) => {
              const active =
                inputs.multipleCompressionPct === preset.inputs.multipleCompressionPct &&
                inputs.growthHaircutPts === preset.inputs.growthHaircutPts &&
                inputs.topPositionDrawdownPct === preset.inputs.topPositionDrawdownPct;
              return (
                <button
                  key={preset.label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setInputs(preset.inputs)}
                  className={`rounded-lg px-2 py-1 text-2xs font-medium transition-colors cursor-pointer ${
                    active
                      ? "bg-[var(--text-primary)] text-[var(--bg)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
            {isStressed && (
              <button
                type="button"
                onClick={() => setInputs(STRESS_PRESETS[0].inputs)}
                aria-label="Reset stress test"
                className="rounded-lg p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="mt-4 space-y-3.5">
          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="text-[var(--text-secondary)]">Multiple</span>
              <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                {inputs.multipleCompressionPct < 0 ? `−${Math.abs(inputs.multipleCompressionPct)}` : 0}%
              </span>
            </div>
            <input
              type="range"
              min={-40}
              max={0}
              step={5}
              value={inputs.multipleCompressionPct}
              style={rangeProgressStyle(inputs.multipleCompressionPct, -40, 0)}
              onChange={(e) =>
                setInputs((prev) => ({
                  ...prev,
                  multipleCompressionPct: Number(e.target.value),
                }))
              }
              aria-label="Exit multiple compression percentage"
              className="amber-range w-full"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="text-[var(--text-secondary)]">Growth</span>
              <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                {inputs.growthHaircutPts > 0 ? `−${inputs.growthHaircutPts} pts/yr` : "0 pts/yr"}
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={8}
              step={1}
              value={inputs.growthHaircutPts}
              style={rangeProgressStyle(inputs.growthHaircutPts, 0, 8)}
              onChange={(e) =>
                setInputs((prev) => ({
                  ...prev,
                  growthHaircutPts: Number(e.target.value),
                }))
              }
              aria-label="Annual revenue growth haircut percentage points"
              className="amber-range w-full"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="text-[var(--text-secondary)]">
                Top holding{" "}
                {stress.topHoldingTicker && (
                  <span className="font-mono-num text-[var(--text-muted)]">
                    ({stress.topHoldingTicker}, {stress.topHoldingWeightPct.toFixed(0)}%)
                  </span>
                )}
              </span>
              <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                {inputs.topPositionDrawdownPct < 0 ? `−${Math.abs(inputs.topPositionDrawdownPct)}` : 0}%
              </span>
            </div>
            <input
              type="range"
              min={-50}
              max={0}
              step={5}
              value={inputs.topPositionDrawdownPct}
              style={rangeProgressStyle(inputs.topPositionDrawdownPct, -50, 0)}
              onChange={(e) =>
                setInputs((prev) => ({
                  ...prev,
                  topPositionDrawdownPct: Number(e.target.value),
                }))
              }
              aria-label="Top holding drawdown shock percentage"
              aria-describedby="stress-top-holding-impact"
              className="amber-range w-full"
            />
            <p id="stress-top-holding-impact" className="sr-only">
              Applies to the estimated value and the modeled exit price of this holding.
            </p>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3">
          <div>
            <div className="text-2xs text-[var(--text-muted)]">Estimated value impact</div>
            <div
              className={`font-mono-num mt-0.5 text-lg font-semibold ${
                stress.estimatedDrawdownPct < -15
                  ? "text-[var(--negative)]"
                  : stress.estimatedDrawdownPct < 0
                    ? "text-[var(--amber)]"
                    : "text-[var(--text-primary)]"
              }`}
            >
              {formatPct(stress.estimatedDrawdownPct, true)}
            </div>
            {dollarImpact !== null && (
              <div className="font-mono-num text-2xs text-[var(--text-secondary)]">
                {dollarImpact < 0 ? `−$${Math.abs(dollarImpact).toLocaleString("en-US")}` : "$0"}
              </div>
            )}
          </div>

          <div>
            <div
              className="text-2xs text-[var(--text-muted)]"
              title="Uses enterprise or equity IRR based on each holding's valuation lens"
            >
              Stressed 5Y weighted IRR
            </div>
            <div className="font-mono-num mt-0.5 text-lg font-semibold text-[var(--text-primary)]">
              {stress.stressedModelIrrPct !== null
                ? `${formatPct(stress.stressedModelIrrPct, true)}/yr`
                : "N/A"}
            </div>
            <div className="font-mono-num text-2xs text-[var(--text-secondary)]">
              {stress.irrSource === "theses" && stress.thesisIrrDeltaPct !== null ? (
                `${formatPct(stress.thesisIrrDeltaPct, true)} pts vs. base (${stress.thesisCoveredCount})`
              ) : stress.irrSource === "mixed" && stress.modelIrrDeltaPct !== null ? (
                `${formatPct(stress.modelIrrDeltaPct, true)} pts vs. base (${stress.thesisCoveredCount} theses + base)`
              ) : stress.irrSource === "base" && stress.modelIrrDeltaPct !== null ? (
                <span className="inline-flex flex-wrap items-center gap-x-1.5">
                  <span>{formatPct(stress.modelIrrDeltaPct, true)} pts (base model)</span>
                  {stress.topHoldingTicker && (
                    <Link
                      href={`/t/${stress.topHoldingTicker}?tab=dcf&model=scenario`}
                      prefetch={false}
                      rel="nofollow"
                      className="font-sans font-medium text-[var(--amber)] hover:underline"
                    >
                      Customize →
                    </Link>
                  )}
                </span>
              ) : stress.topHoldingTicker ? (
                <Link
                  href={`/t/${stress.topHoldingTicker}?tab=dcf&model=scenario`}
                      prefetch={false}
                  rel="nofollow"
                  className="font-sans font-medium text-[var(--amber)] hover:underline"
                >
                  Save a thesis to model →
                </Link>
              ) : (
                "Save theses to model"
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Right: SBC & Dilution Attribution */}
      <section className="card p-5 lg:col-span-6">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            SBC &amp; dilution attribution
          </h2>
          <span className="text-2xs text-[var(--text-muted)]">
            % of SBC drag
          </span>
        </div>

        <div className="mt-3.5 space-y-3">
          {attribution.slice(0, 6).map((row) => (
            <div key={row.ticker}>
              <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                <Link
                  href={`/t/${row.ticker}/sbc`}
                  prefetch={false}
                  className="inline-flex min-w-0 items-center gap-1.5 hover:text-[var(--amber)]"
                >
                  <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                    {row.ticker}
                  </span>
                  <span className="truncate text-[var(--text-secondary)]">
                    {formatAllocationPct(row.weightPct)} wt, {formatPct(row.sbcPctRevenue)} SBC/Rev
                  </span>
                </Link>
                <div className="font-mono-num shrink-0 text-right text-2xs">
                  <span className="font-semibold text-[var(--sbc)]">
                    {row.shareOfPortfolioSbcPct}% of drag
                  </span>
                  <span className="ml-2 text-[var(--text-muted)]">
                    ({formatAnnualRate(row.netDilutionCagr)})
                  </span>
                </div>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                <div
                  className="h-full rounded-full bg-[var(--sbc)]"
                  style={{ width: `${Math.min(100, row.shareOfPortfolioSbcPct)}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
