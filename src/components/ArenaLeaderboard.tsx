"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowRight, Bot, Calendar, Info, Trophy } from "lucide-react";
import type { ArenaLeaderboardEntry } from "@/data/arena-repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { CommunityThesesPanel } from "@/components/CommunityThesesPanel";
import { ProfileAvatar } from "@/components/ProfileAvatar";
import { formatPct } from "@/lib/finance";
import { compareProfileEntries } from "@/lib/arena-period";
import { roundWeightsToHundred } from "@/lib/arena-weights";

interface ArenaLeaderboardProps {
  currentMonth: string;
  portfolios: ArenaLeaderboardEntry[];
  benchmarks: Record<string, number>;
  entryBenchmarks: Record<string, number>;
}

type Timeframe = "monthly" | "yearly" | "all";
type TypeFilter = "all" | "community" | "bots";

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatMonthKey(ym: string): string {
  const [y, m] = ym.split("-");
  const idx = Number(m) - 1;
  return MONTH_NAMES[idx] ? `${MONTH_NAMES[idx]} ${y}` : ym;
}

export function ArenaLeaderboard({
  currentMonth,
  portfolios,
  benchmarks,
  entryBenchmarks,
}: ArenaLeaderboardProps) {
  const [timeframe, setTimeframe] = useState<Timeframe>("monthly");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [showRules, setShowRules] = useState(false);

  const availableMonths = useMemo(() => {
    const set = new Set<string>();
    for (const p of portfolios) {
      if (/^\d{4}-\d{2}$/.test(p.periodKey)) {
        set.add(p.periodKey);
      }
    }
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [portfolios]);

  const availableYears = useMemo(() => {
    const set = new Set<string>();
    for (const p of portfolios) {
      if (/^\d{4}$/.test(p.periodKey)) {
        set.add(p.periodKey);
      } else if (/^\d{4}-\d{2}$/.test(p.periodKey)) {
        set.add(p.periodKey.slice(0, 4));
      }
    }
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [portfolios]);

  const currentYear = currentMonth.slice(0, 4);
  const [selectedMonth, setSelectedMonth] = useState<string>(
    availableMonths[0] ?? currentMonth
  );
  const [selectedYear, setSelectedYear] = useState<string>(
    availableYears[0] ?? currentYear
  );

  const { topTen, allFinalized } = useMemo(() => {
    const byType = portfolios.filter((p) => {
      if (typeFilter === "community" && p.isBot) return false;
      if (typeFilter === "bots" && !p.isBot) return false;
      return true;
    });

    let scoped: ArenaLeaderboardEntry[];
    if (timeframe === "monthly") {
      scoped = byType.filter((p) => p.periodKey === selectedMonth);
    } else if (timeframe === "yearly") {
      scoped = byType.filter(
        (p) => p.periodKey === selectedYear ||
          (!p.isBot && p.periodKey.startsWith(`${selectedYear}-`))
      );
    } else {
      // Show the same portfolio featured on the investor profile.
      const byHandle = new Map<string, ArenaLeaderboardEntry>();
      for (const p of byType) {
        const key = p.handle.toLowerCase();
        const existing = byHandle.get(key);
        if (!existing || compareProfileEntries(p, existing, currentMonth) < 0) {
          byHandle.set(key, p);
        }
      }
      scoped = [...byHandle.values()];
    }

    return {
      topTen: scoped.sort((a, b) => b.totalReturnPct - a.totalReturnPct).slice(0, 10),
      allFinalized: scoped.every((entry) => entry.isFinalized),
    };
  }, [portfolios, timeframe, typeFilter, selectedMonth, selectedYear, currentMonth]);

  const isViewingArchive =
    (timeframe === "monthly" && selectedMonth < currentMonth) ||
    (timeframe === "yearly" && selectedYear < currentYear);

  // Keep the calendar-period benchmark in the header.
  const activeBenchmarkKey =
    timeframe === "monthly"
      ? selectedMonth
      : timeframe === "yearly"
        ? selectedYear
        : null;
  const spyBenchmark = activeBenchmarkKey ? benchmarks[activeBenchmarkKey] : undefined;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="arena" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-5 sm:px-6">
        <section className="flex flex-col justify-between gap-3 pb-2 pt-1 sm:flex-row sm:items-end sm:pt-2">
          <div>
            <p className="eyebrow text-[var(--amber)]">Verified Paper Portfolios</p>
            <div className="mt-1 flex flex-wrap items-baseline gap-3">
              <h1 className="text-3xl font-semibold tracking-[-0.03em] text-[var(--text-primary)] sm:text-4xl">
                Arena
              </h1>
              <button
                type="button"
                onClick={() => setShowRules((prev) => !prev)}
                aria-expanded={showRules}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <Info className="h-3 w-3" aria-hidden="true" />
                How it works
              </button>
            </div>
            {showRules && (
              <p className="mt-2 max-w-xl rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                Enter a 3–10 stock paper portfolio from the Portfolio Builder. Entry prices lock at verified market close, returns are time-weighted across rebalances, and every entry is benchmarked against SPY over the exact same window.
              </p>
            )}
          </div>

          <Link
            href="/portfolio"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 self-start rounded-lg bg-[var(--cta-bg)] px-3.5 text-xs font-semibold text-[var(--cta-fg)] transition-colors hover:bg-[var(--cta-bg-hover)] sm:self-auto"
          >
            Enter Portfolio
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </section>

        {/* Primary Timeframe + Type Controls */}
        <section className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <div className="segmented">
            {(
              [
                { id: "monthly", label: "Monthly" },
                { id: "yearly", label: "Yearly" },
                { id: "all", label: "All-Time" },
              ] as const
            ).map((tf) => (
              <button
                key={tf.id}
                type="button"
                onClick={() => setTimeframe(tf.id)}
                aria-pressed={timeframe === tf.id}
              >
                {tf.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {typeof spyBenchmark === "number" && (
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-xs">
                <span className="text-[var(--text-muted)]">S&amp;P 500</span>
                <span
                  className={`font-mono-num font-semibold ${
                    spyBenchmark >= 0
                      ? "text-[var(--positive)]"
                      : "text-[var(--negative)]"
                  }`}
                >
                  {formatPct(spyBenchmark, true)}
                </span>
              </div>
            )}
            {(
              [
                { id: "all", label: "All" },
                { id: "community", label: "Community" },
                { id: "bots", label: "Strategy Bots" },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setTypeFilter(f.id)}
                className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  typeFilter === f.id
                    ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </section>

        {/* Past Month / Past Year Selector Bar */}
        {timeframe === "monthly" && availableMonths.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-2xs text-[var(--text-muted)] mr-1">
              <Calendar className="h-3 w-3" />
              Month:
            </span>
            {availableMonths.length > 4 ? (
              <select
                aria-label="Select Arena month"
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(e.target.value)}
                className="font-mono-num h-8 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-0 text-xs leading-normal font-medium text-[var(--text-primary)] focus:border-[var(--amber-border)] focus:outline-none"
              >
                {availableMonths.map((ym) => (
                  <option key={ym} value={ym}>
                    {formatMonthKey(ym)}{ym === currentMonth ? " (Live)" : ""}
                  </option>
                ))}
              </select>
            ) : (
              availableMonths.map((ym) => {
                const active = ym === selectedMonth;
                return (
                  <button
                    key={ym}
                    type="button"
                    onClick={() => setSelectedMonth(ym)}
                    className={`font-ticker rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                        : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {formatMonthKey(ym)}
                    {ym === currentMonth ? " (Live)" : ""}
                  </button>
                );
              })
            )}
          </div>
        )}

        {timeframe === "yearly" && availableYears.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-2xs text-[var(--text-muted)] mr-1">
              <Calendar className="h-3 w-3" />
              Year:
            </span>
            {availableYears.map((yr) => {
              const active = yr === selectedYear;
              return (
                <button
                  key={yr}
                  type="button"
                  onClick={() => setSelectedYear(yr)}
                  className={`font-mono-num rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
                    active
                      ? "bg-[var(--text-primary)] text-[var(--bg)]"
                      : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {yr}
                  {yr === currentYear ? " (Live)" : ""}
                </button>
              );
            })}
          </div>
        )}

        {/* Top 10 Ranked Leaderboard */}
        <section className="mt-5">
          {topTen.length === 0 ? (
            <div className="card p-8 text-center">
              <div className="text-sm font-medium text-[var(--text-primary)]">
                No portfolios in this leaderboard yet
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                Be the first to enter a 3–10 stock portfolio from the Portfolio builder.
              </p>
              <Link
                href="/portfolio"
                className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--cta-bg)] px-3.5 text-xs font-semibold text-[var(--cta-fg)] transition-colors hover:bg-[var(--cta-bg-hover)]"
              >
                Go to Portfolio Builder
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          ) : (
            <div className="card overflow-hidden">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface-subtle)]/50 px-4 py-2.5 sm:px-5">
                <span className="eyebrow">
                  Ranked Portfolios ({topTen.length})
                  {isViewingArchive && allFinalized ? " · Finalized" : ""}
                </span>
                <span className="eyebrow hidden sm:inline">
                  {allFinalized ? "Period Return" : "Return vs. SPY"}
                </span>
              </div>
              <div className="divide-y divide-[var(--border)]">
                {topTen.map((p, idx) => (
                  <Link
                    key={p.id}
                    href={`/arena/${p.id}`}
                    prefetch={false}
                    className={`group flex flex-col justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-[var(--surface-subtle)]/60 sm:flex-row sm:items-center sm:px-5 ${
                      idx === 0
                        ? "border-l-2 border-l-yellow-500/80"
                        : idx === 1
                          ? "border-l-2 border-l-slate-400/70"
                          : idx === 2
                            ? "border-l-2 border-l-orange-500/70"
                            : ""
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <div className="flex shrink-0 items-center gap-2.5 pt-0.5">
                        <div
                          title={
                            idx === 0
                              ? "1st Place (Gold)"
                              : idx === 1
                                ? "2nd Place (Silver)"
                                : idx === 2
                                  ? "3rd Place (Bronze)"
                                  : `Rank #${idx + 1}`
                          }
                          className={`font-ticker w-7 text-center text-xs font-bold ${
                            idx === 0
                              ? "text-yellow-600 dark:text-yellow-400"
                              : idx === 1
                                ? "text-slate-500 dark:text-slate-300"
                                : idx === 2
                                  ? "text-orange-700 dark:text-orange-400"
                                  : "text-[var(--text-muted)]"
                          }`}
                        >
                          #{idx + 1}
                        </div>
                        <ProfileAvatar icon={p.avatarIcon} size="md" />
                      </div>

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                            {p.title}
                          </span>
                          {idx === 0 && isViewingArchive && allFinalized && (
                            <span className="inline-flex items-center gap-1 rounded bg-[var(--amber-soft)] px-1.5 py-0.5 text-2xs font-semibold text-[var(--amber)] ring-1 ring-inset ring-[var(--amber-border)]">
                              <Trophy className="h-3 w-3" />
                              Winner
                            </span>
                          )}
                          {p.isBot ? (
                            <span className="inline-flex items-center gap-1 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs font-medium text-[var(--text-secondary)] ring-1 ring-inset ring-[var(--border)]">
                              <Bot className="h-3 w-3" aria-hidden="true" />
                              {p.botTheme}
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded bg-[var(--positive)]/10 px-1.5 py-0.5 text-2xs font-medium text-[var(--positive)]">
                              Community
                            </span>
                          )}
                          <span className="font-ticker text-2xs text-[var(--text-muted)]">
                            {p.handle}
                            {!allFinalized && !p.isFinalized ? ` · ${p.lockedAt.slice(0, 10)}` : ""}
                          </span>
                        </div>

                        <div className="mt-2 flex flex-wrap gap-1">
                          {(() => {
                            const rounded = roundWeightsToHundred(
                              p.positions.map((pos) => pos.weightPct)
                            );
                            return p.positions.map((pos, posIdx) => (
                              <span
                                key={pos.ticker}
                                className="font-ticker rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs text-[var(--text-secondary)]"
                              >
                                <strong className="text-[var(--text-primary)]">
                                  {pos.ticker}
                                </strong>{" "}
                                {rounded[posIdx]}%
                              </span>
                            ));
                          })()}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center justify-between gap-4 border-t border-[var(--border)] pt-2.5 sm:flex-col sm:items-end sm:border-t-0 sm:pt-0">
                      <span className="text-2xs text-[var(--text-muted)] sm:hidden">
                        {p.isFinalized ? "Period Return" : "Total Return"}
                      </span>
                      <div className="text-right">
                        <div
                          className={`font-mono-num text-xl font-semibold tracking-[-0.02em] ${
                            p.totalReturnPct > 0
                              ? "text-[var(--positive)]"
                              : p.totalReturnPct < 0
                                ? "text-[var(--negative)]"
                                : "text-[var(--text-primary)]"
                          }`}
                        >
                          {formatPct(p.totalReturnPct, true)}
                        </div>
                        {typeof entryBenchmarks[p.id] === "number" && (
                          <div className="font-mono-num text-2xs text-[var(--text-muted)]">
                            {formatPct(p.totalReturnPct - entryBenchmarks[p.id], true)} vs SPY
                          </div>
                        )}
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
            </div>
          )}
        </section>
        <CommunityThesesPanel />
        <SiteFooter />
      </main>
    </div>
  );
}
