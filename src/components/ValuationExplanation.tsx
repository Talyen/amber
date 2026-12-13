import { annualGrowth, type TrendPoint } from "@/lib/financial-trends";
import type { OfficialValuation } from "@/lib/official-valuation";
import { formatPct } from "@/lib/finance";
import type { SensitivityEffect } from "@/lib/operating-valuation/sensitivities";
import { largestEffect, valuationRange } from "@/lib/valuation-explanation";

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
  const effect = largestEffect(effects);
  const { bank, comparison, fairValue, fiveYearTarget, hurdleRate } = value;
  const breakEven = comparison.price * (1 + hurdleRate) ** 5;
  const cheaper = comparison.price < fairValue;
  const growth = annualGrowth(points.map(point => point.revenue));
  const first = points[0], last = points.at(-1);
  return (
    <section aria-label="Valuation rationale" className="card grid gap-6 p-5 lg:grid-cols-[1.4fr_1fr] lg:p-6">
      <div className="space-y-3 text-sm text-[var(--text-secondary)]">
        <h2 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">Why Amber estimates {usd.format(fairValue)} per share</h2>
        {!bank && growth != null && last && <p>
          From FY{first.year} to FY{last.year}, revenue {growth < 0 ? "fell" : "grew"} {formatPct(Math.abs(growth))} a year.
          {first.margin != null && last.margin != null && ` Operating margin moved from ${formatPct(first.margin)} to ${formatPct(last.margin)}.`}
          {cashMargin != null && sectorMargin != null && ` The latest True FCF margin is ${formatPct(cashMargin)}, versus a sector median of ${formatPct(sectorMargin)} (${sector}).`}
        </p>}
        <p>
          {bank ? <>The model starts with {usd.format(bank.tangibleBookPerShare)} of tangible book value per share and a {pct(Math.max(0, Math.min(.25, bank.normalizedReturnOnTangibleEquity)))} return on that equity.
            It projects a {pct(bank.payoutRatio)} payout subject to capital needs. Discounted distributions contribute {usd.format(bank.presentValueOfDistributions)} and the discounted year-five share price contributes {usd.format(bank.presentValueOfTerminalPrice)}.</> :
            <>Amber starts with {pct(hurdleRate)} annual price growth, then adjusts for sales growth, margin changes, dilution and how much investors pay for operating earnings compared with peers.
              {value.method === "cappedBlend" && " It also blends in a growth estimate with a limit on its influence."}
              {" "}The five-year target is {usd.format(fiveYearTarget)}. Discounting it at {pct(hurdleRate)} a year gives {usd.format(fairValue)} on the valuation date.</>}
        </p>
        {effect && <p>The most influential assumption tested was “{effect.assumption}”. It {effect.changeUsdPerShare > 0 ? "raised" : "lowered"} the estimate by {usd.format(Math.abs(effect.changeUsdPerShare))} per share.</p>}
        <p><strong className="text-[var(--text-primary)]">What could change the conclusion? </strong>
          {bank ? <>Lower returns on equity or more capital held back for credit losses could reduce shareholder payouts. The model assumes returns converge to {pct(bank.terminalReturnOnTangibleEquity)}.</> :
            <>At the {usd.format(comparison.price)} close on {comparison.date}, a five-year target of {usd.format(breakEven)} would imply fair value equal to price.
              {cheaper ? " Slower sales, lower margins or more shares could erase the upside." : " Faster sales growth or higher margins could justify a higher target."}</>}
        </p>
        <p className="text-xs">Valued {value.valuationDate} · Filing period ended {value.filingPeriodEnd}
          {value.provisional && " · Provisional earnings"}
          {value.withinResearchUniverse === false && " · Outside the model’s original research group"}
          {value.filingAccession && value.issuerId && /^\d{10}-\d\d-\d{6}$/.test(value.filingAccession) &&
            <a className="ml-2 text-[var(--amber)] underline" href={`https://www.sec.gov/Archives/edgar/data/${Number(value.issuerId)}/${value.filingAccession.replaceAll("-","")}/${value.filingAccession}-index.htm`}>Source filing</a>}
        </p>
      </div>
      {range && <div className="self-center rounded-lg bg-[var(--surface-subtle)] p-4">
        <h3 className="font-semibold">Fair value sensitivity</h3>
        <p className="mt-1 text-xs text-[var(--text-secondary)]">Only the {range.variable} changes. Each bar shows the resulting value per share.</p>
        <div className="mt-4 space-y-3">
          {[[range.left, range.low], [range.base, fairValue], [range.right, range.high]].map(([input, result], i) => (
            <div key={i}>
              <div className="flex items-center justify-between text-sm tabular-nums"><span>{pct(input)}{i === 1 && " · Amber"}</span><strong>{usd.format(result)}</strong></div>
              <div className="mt-1 h-2 rounded bg-[var(--border)]"><div className={`h-full rounded ${i === 1 ? "bg-[var(--amber)]" : "bg-[var(--text-secondary)]/50"}`} style={{width: `${result / range.high * 100}%`}} /></div>
            </div>
          ))}
        </div>
      </div>}
    </section>
  );
}
