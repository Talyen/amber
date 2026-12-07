"use client";

import {
  type CompanyBriefingData,
  type PillarTone,
} from "@/lib/insights";
import {
  type ComputedAnnual,
  formatCurrencyCompact,
  formatPct,
} from "@/lib/finance";

interface CompanyBriefingProps {
  ticker: string;
  companyName: string;
  annualForm: string;
  briefing: CompanyBriefingData;
  series: ComputedAnnual[];
  cashAndEquiv?: number;
  totalDebt?: number;
  impliedCagr?: number | null;
  onNavigateTab: (tab: "fcf" | "dcf" | "diffs") => void;
}

const PILLAR_META: Record<CompanyBriefingData["pillars"][number]["id"], { label: string }> = {
  growth: { label: "Growth" },
  cash: { label: "Real Cash" },
  balance: { label: "Balance Sheet" },
  expectations: { label: "Expectations" },
};

function badgeClass(tone: PillarTone): string {
  switch (tone) {
    case "positive":
      return "bg-[var(--positive)]/12 text-[var(--positive)]";
    case "amber":
      return "bg-[var(--amber-soft)] text-[var(--amber)]";
    case "negative":
      return "bg-[var(--negative)]/12 text-[var(--negative)]";
    default:
      return "bg-[var(--surface-subtle)] text-[var(--text-secondary)]";
  }
}

export function CompanyBriefing({
  briefing,
  series,
  cashAndEquiv,
  totalDebt,
  impliedCagr = null,
  onNavigateTab,
}: CompanyBriefingProps) {
  const latest = series[series.length - 1];
  const fiscal = series.filter(row => row.fiscalYear !== "TTM");
  const firstFiscal = fiscal[0];
  const lastFiscal = fiscal.at(-1);
  const maxFiscalRevenue = Math.max(1, ...fiscal.map(row => row.revenue));

  // Inline sparkline path for Growth pillar
  const sparkPoints = fiscal.map((s, i) => {
    const x = fiscal.length === 1 ? 60 : (i / (fiscal.length - 1)) * 120;
    const y = 26 - Math.max(2, (s.revenue / maxFiscalRevenue) * 22);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  function renderPillarVisual(id: CompanyBriefingData["pillars"][number]["id"]) {
    if (id === "growth" && firstFiscal && lastFiscal) {
      return (
        <div className="mt-4 flex items-center justify-between gap-3">
          <div className="font-mono-num text-[11px] text-[var(--text-secondary)]">
            <span>{formatCurrencyCompact(firstFiscal.revenue)}</span>
            <span className="mx-1.5 text-[var(--text-muted)]">→</span>
            <strong className="text-[var(--text-primary)]">
              {formatCurrencyCompact(lastFiscal.revenue)}
            </strong>
          </div>
          <svg
            viewBox="0 0 120 28"
            className="h-6 w-24 shrink-0 overflow-visible"
            aria-hidden="true"
          >
            <polyline
              fill="none"
              stroke="var(--amber)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={sparkPoints.join(" ")}
            />
          </svg>
        </div>
      );
    }

    if (id === "cash" && latest) {
      const base = Math.max(1, Math.abs(latest.reportedFcf), latest.sbc, Math.abs(latest.trueFcf));
      const truePct = Math.max(0, Math.min(100, (Math.max(0, latest.trueFcf) / base) * 100));
      const sbcPct = Math.max(0, Math.min(100, (latest.sbc / base) * 100));
      return (
        <div className="mt-4 space-y-1.5">
          <div className="font-mono-num flex items-center justify-between text-[11px]">
            <span className="text-[var(--text-secondary)]">
              True <strong className="text-[var(--amber)]">{formatCurrencyCompact(latest.trueFcf)}</strong>
            </span>
            <span className="text-[var(--text-muted)]">
              SBC <strong className="text-[var(--sbc)]">−{formatCurrencyCompact(latest.sbc)}</strong>
            </span>
          </div>
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
            {truePct > 0 && (
              <div
                className="h-full bg-[var(--amber)]"
                style={{ width: `${Math.min(100, truePct)}%` }}
              />
            )}
            {sbcPct > 0 && (
              <div
                className="h-full bg-[var(--sbc)]"
                style={{ width: `${Math.min(100 - truePct, sbcPct)}%` }}
              />
            )}
          </div>
        </div>
      );
    }

    if (id === "balance" && typeof cashAndEquiv === "number" && typeof totalDebt === "number") {
      const total = Math.max(1, cashAndEquiv + totalDebt);
      const cashPct = Math.max(2, (cashAndEquiv / total) * 100);
      const debtPct = Math.max(totalDebt > 0 ? 2 : 0, (totalDebt / total) * 100);
      return (
        <div className="mt-4 space-y-1.5">
          <div className="font-mono-num flex items-center justify-between text-[11px]">
            <span className="text-[var(--text-secondary)]">
              Cash <strong className="text-[var(--positive)]">{formatCurrencyCompact(cashAndEquiv)}</strong>
            </span>
            <span className="text-[var(--text-muted)]">
              Debt <strong className="text-[var(--text-primary)]">{formatCurrencyCompact(totalDebt)}</strong>
            </span>
          </div>
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
            <div className="h-full bg-[var(--positive)]" style={{ width: `${cashPct}%` }} />
            <div className="h-full bg-[var(--reported)]" style={{ width: `${debtPct}%` }} />
          </div>
        </div>
      );
    }

    if (id === "expectations" && impliedCagr !== null) {
      const lo = Math.min(0, briefing.revenueCagr, impliedCagr) - 2;
      const hi = Math.max(25, briefing.revenueCagr, impliedCagr) + 2;
      const span = Math.max(10, hi - lo);
      const histPos = Math.max(4, Math.min(96, ((briefing.revenueCagr - lo) / span) * 100));
      const impPos = Math.max(4, Math.min(96, ((impliedCagr - lo) / span) * 100));
      return (
        <div className="mt-4 space-y-1.5">
          <div className="font-mono-num flex items-center justify-between text-[11px]">
            <span className="text-[var(--text-muted)]">
              Hist <strong className="text-[var(--text-primary)]">{formatPct(briefing.revenueCagr)}</strong>
            </span>
            <span className="text-[var(--text-muted)]">
              Priced-In <strong className="text-[var(--amber)]">{formatPct(impliedCagr)}</strong>
            </span>
          </div>
          <div className="relative h-1.5 w-full rounded-full bg-[var(--surface-subtle)]">
            <div
              className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-[var(--surface)] bg-[var(--text-secondary)]"
              style={{ left: `${histPos}%` }}
              title={`Historical: ${formatPct(briefing.revenueCagr)}/yr`}
            />
            <div
              className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--surface)] bg-[var(--amber)] shadow-xs"
              style={{ left: `${impPos}%` }}
              title={`Priced-In: ${formatPct(impliedCagr)}/yr`}
            />
          </div>
        </div>
      );
    }

    return (
      <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
        {briefing.pillars.find((p) => p.id === id)?.explanation}
      </p>
    );
  }

  return (
    <div className="space-y-6">
      <section aria-label="60-second company briefing" className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {briefing.pillars.map((pillar) => {
          const meta = PILLAR_META[pillar.id];
          const action = pillar.actionTab;
          const Wrapper = action ? "button" : "div";
          return (
            <Wrapper
              key={pillar.id}
              {...(action ? { type: "button" as const, onClick: () => onNavigateTab(action) } : {})}
              className={`card flex flex-col p-5 text-left ${action ? "transition-shadow hover:shadow-[0_0_0_1px_var(--border-strong)] cursor-pointer" : ""}`}
            >
              <span className="flex w-full items-center justify-between gap-2">
                <span className="text-xs text-[var(--text-secondary)]">{meta.label}</span>
                <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${badgeClass(pillar.tone)}`}>
                  {pillar.verdict}
                </span>
              </span>
              <span className="font-mono-num mt-2 block text-2xl font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {pillar.headlineStat}
              </span>
              <span className="block w-full">{renderPillarVisual(pillar.id)}</span>
            </Wrapper>
          );
        })}
      </section>

      {briefing.standouts.length > 0 && (
        <section aria-labelledby="key-signals" className="card p-5">
          <h3 id="key-signals" className="text-sm font-semibold text-[var(--text-primary)]">
            Key Signals
          </h3>
          <ul className="mt-2 divide-y divide-[var(--border)]">
            {briefing.standouts.map((item) => (
              <li key={item.id} className="flex items-baseline gap-3 py-2.5" title={item.detail}>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${badgeClass(item.tone)}`}>
                  {item.tag}
                </span>
                <span className="text-sm text-[var(--text-primary)]">{item.title}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
