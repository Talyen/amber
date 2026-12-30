import { longRunReturnOnTangibleEquity } from "@/lib/bank-valuation/model";
import { annualGrowth, type TrendPoint } from "@/lib/financial-trends";
import type { OfficialValuation } from "@/lib/official-valuation";
import { ShortDate } from "@/components/ShortDate";
import { formatPct } from "@/lib/finance";
import type { SensitivityEffect } from "@/lib/operating-valuation/sensitivities";
import { fundamentalRange, impliedFiveYearIrr, largestEffect, valuationRange } from "@/lib/valuation-explanation";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const pct = (n: number) => formatPct(n * 100);

export function ValuationExplanation({ value, effects, points, sector, sectorMargin, cashMargin }: {
  value: OfficialValuation;
  effects?: SensitivityEffect[];
  points: TrendPoint[];
  sector: string;
  sectorMargin?: number | null;
  cashMargin: number | null;
}) {
  if (value.status !== "valued") {
    return <section className="card p-5">
      <h2 className="text-base font-semibold">Why there’s no fair value estimate</h2>
      <p className="mt-2 text-sm text-[var(--text-secondary)]">{value.reason}</p>
    </section>;
  }
  const range = valuationRange(value);
  const businessRange = fundamentalRange(value, effects);
  const impliedIrr = impliedFiveYearIrr(value);
  const effect = largestEffect(effects);
  const { bank, comparison, fairValue, fiveYearTarget, hurdleRate } = value;
  const breakEven = comparison.price * (1 + hurdleRate) ** 5;
  const cheaper = comparison.price < fairValue;
  const growth = annualGrowth(points.map(point => point.revenue));
  const first = points[0], last = points.at(-1);
  const bankRote = bank ? Math.max(0, Math.min(0.25, bank.normalizedReturnOnTangibleEquity)) : null;
  return (
    <section aria-label="Valuation rationale" className="card grid gap-6 p-5 lg:grid-cols-[1.4fr_1fr] lg:p-6">
      <div className="space-y-4 text-sm text-[var(--text-secondary)]">
        <h2 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
          Why Amber estimates {usd.format(fairValue)} per share
        </h2>

        <dl className="divide-y divide-[var(--border)] border-y border-[var(--border)] text-xs">
          {!bank && growth != null && last && (
            <div className="grid gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
              <dt className="font-medium text-[var(--text-muted)]">Operating track</dt>
              <dd className="tabular-nums text-[var(--text-primary)]">
                Rev {growth < 0 ? "−" : "+"}{formatPct(Math.abs(growth))}/yr (FY{first.year}–FY{last.year})
                {first.margin != null && last.margin != null && `, op margin ${formatPct(first.margin)} → ${formatPct(last.margin)}`}
                {cashMargin != null && sectorMargin != null && `, True FCF ${formatPct(cashMargin)} vs. ${formatPct(sectorMargin)} ${sector} median`}
              </dd>
            </div>
          )}

          <div className="grid gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
            <dt className="font-medium text-[var(--text-muted)]">{bank ? "Bank model" : "5-year target"}</dt>
            <dd className="tabular-nums text-[var(--text-primary)]">
              {bank && bankRote !== null ? (
                <>
                  TBV {usd.format(bank.tangibleBookPerShare)}, {pct(bankRote)} ROTE, {pct(bank.payoutRatio)} payout → {usd.format(bank.presentValueOfDistributions)} PV distributions + {usd.format(bank.presentValueOfTerminalPrice)} PV terminal
                </>
              ) : (
                <>
                  {usd.format(fiveYearTarget)} discounted at {pct(hurdleRate)}/yr → {usd.format(fairValue)}
                </>
              )}
            </dd>
          </div>

          {impliedIrr !== null && (
            <div className="grid gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
              <dt className="font-medium text-[var(--text-muted)]">Implied 5-yr IRR</dt>
              <dd className="tabular-nums text-[var(--text-primary)]">
                {impliedIrr < 0 ? "−" : ""}{pct(Math.abs(impliedIrr))}/yr at {usd.format(comparison.price)} close (vs. {pct(hurdleRate)} hurdle)
              </dd>
            </div>
          )}

          {effect && (
            <div className="grid gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
              <dt className="font-medium text-[var(--text-muted)]">Top sensitivity</dt>
              <dd className="tabular-nums text-[var(--text-primary)]">
                “{effect.assumption}” ({effect.changeUsdPerShare > 0 ? "+" : "−"}{usd.format(Math.abs(effect.changeUsdPerShare))}/sh)
              </dd>
            </div>
          )}

          {value.materialAcquisition && (
            <div className="grid gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
              <dt className="font-medium text-[var(--text-muted)]">Acquired growth</dt>
              <dd className="text-[var(--text-secondary)]">
                Growth in the year to <ShortDate iso={value.materialAcquisition.through} /> includes a large acquisition. {value.materialAcquisition.proFormaGrowth === undefined
                  ? "This estimate counts purchased sales as if they were organic."
                  : `This estimate uses ${pct(value.materialAcquisition.proFormaGrowth)} growth, which leaves out the purchased sales.`}
              </dd>
            </div>
          )}

          <div className="grid gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
            <dt className="font-medium text-[var(--text-muted)]">What changes it</dt>
            <dd className="text-[var(--text-secondary)]">
              {bank ? (
                <>
                  Assumes ROTE {bank.franchiseRotcePersistence === undefined ? "converges to" : "moves to"} {pct(bank.terminalReturnOnTangibleEquity)}{bank.franchiseRotcePersistence !== undefined && ` in year five, then toward ${pct(longRunReturnOnTangibleEquity)}`}; lower returns or credit-loss reserves reduce payouts.
                </>
              ) : (
                <>
                  Needs a {usd.format(breakEven)} 5-year target to match the {usd.format(comparison.price)} close on <ShortDate iso={comparison.date} />.{" "}
                  {cheaper ? "Slower sales, thinner margins, or dilution erase upside." : "Faster growth or higher margins needed for upside."}
                </>
              )}
            </dd>
          </div>
        </dl>

        <details className="text-xs text-[var(--text-secondary)]">
          <summary className="cursor-pointer select-none font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]">
            How this estimate works
          </summary>
          <p className="mt-2 leading-relaxed">
            {bank ? (
              <>
                The bank model starts from tangible book value per share and normalized return on tangible equity, projects shareholder payouts subject to capital needs, and discounts both distributions and the year-five terminal share price back to the valuation date.
              </>
            ) : (
              <>
                Amber starts with {pct(hurdleRate)} annual price growth, then adjusts for sales growth, margin changes, dilution, and how much investors pay for operating earnings versus peers.
                {value.method === "cappedBlend" && " It also blends in a growth estimate with a cap on its influence."}
                {" "}Discounting the five-year target at {pct(hurdleRate)}/yr gives fair value on the valuation date.
              </>
            )}
          </p>
        </details>

        <p className="text-xs text-[var(--text-muted)]">Valued <ShortDate iso={value.valuationDate} />. Filing period ended <ShortDate iso={value.filingPeriodEnd} />
          {value.provisional && " (provisional earnings)"}
          {value.withinResearchUniverse === false && ". Outside the model’s original research group"}
          {value.filingAccession && value.issuerId && /^\d{10}-\d\d-\d{6}$/.test(value.filingAccession) &&
            <a className="ml-2 text-[var(--amber)] underline" href={`https://www.sec.gov/Archives/edgar/data/${Number(value.issuerId)}/${value.filingAccession.replaceAll("-","")}/${value.filingAccession}-index.htm`}>Source filing</a>}
        </p>
      </div>
      {range && <div className="self-center rounded-lg bg-[var(--surface-subtle)] p-4">
        <h3 className="font-semibold" title={`Only the ${range.variable} changes; each bar is the resulting value per share`}>Fair value sensitivity</h3>
        <p className="mt-0.5 text-xs text-[var(--text-secondary)] first-letter:uppercase">{range.variable}</p>
        <div className="mt-4 space-y-3">
          {[[range.left, range.low], [range.base, fairValue], [range.right, range.high]].map(([input, result], i) => (
            <div key={i}>
              <div className="flex items-center justify-between text-sm tabular-nums"><span>{pct(input)}{i === 1 && " (Amber)"}</span><strong>{usd.format(result)}</strong></div>
              <div className="mt-1 h-2 rounded bg-[var(--border)]"><div className={`h-full rounded ${i === 1 ? "bg-[var(--amber)]" : "bg-[var(--text-secondary)]/50"}`} style={{width: `${result / range.high * 100}%`}} /></div>
            </div>
          ))}
        </div>
        {businessRange && (
          <div className="mt-5 border-t border-[var(--border)] pt-4">
            <h4 className="text-xs font-semibold text-[var(--text-primary)]" title="Spread derived from sales, operating margin, and share-count sensitivity shocks">
              Fundamental range
            </h4>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">Sales, margin, and dilution dispersion</p>
            <div className="mt-2.5 flex items-baseline justify-between text-xs tabular-nums">
              <span className="text-[var(--text-secondary)]">Low <strong className="text-[var(--text-primary)]">{usd.format(businessRange.low)}</strong></span>
              <span className="text-[var(--text-secondary)]">High <strong className="text-[var(--text-primary)]">{usd.format(businessRange.high)}</strong></span>
            </div>
            <div className="relative mt-1.5 h-2 rounded bg-[var(--border)]">
              <div
                className="absolute inset-y-0 rounded bg-[var(--amber)]/70"
                style={{
                  left: `${(businessRange.low / businessRange.high) * 100}%`,
                  width: `${Math.max(4, ((businessRange.high - businessRange.low) / businessRange.high) * 100)}%`,
                }}
              />
            </div>
          </div>
        )}
      </div>}
    </section>
  );
}
