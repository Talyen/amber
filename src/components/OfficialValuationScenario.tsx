"use client";

import { useState, useSyncExternalStore } from "react";
import { valueBank } from "@/lib/bank-valuation/model";
import type { OfficialValuation } from "@/lib/official-valuation";

type Valued = Extract<OfficialValuation, { status: "valued" }>;

const subscribeToHydration = () => () => {};

/** A numeric input shown rounded, whose value stays exact until the user edits it. */
function useExactInput(exact: number) {
  const shown = String(Number(exact.toFixed(2)));
  const [text, setText] = useState(shown);
  return [text, setText, text === shown ? exact : Number(text)] as const;
}

export function OfficialValuationScenario({ valuation }: { valuation: Valued }) {
  // Server-rendered inputs can receive keystrokes before React can retain the edit.
  const interactive = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const earnings = valuation.operating?.annualizedOperatingEarningsPerShare;
  return (
    <fieldset disabled={!interactive} aria-label="Valuation assumptions">
      {valuation.bank ? <BankScenario valuation={valuation} bank={valuation.bank} />
        : earnings ? <OperatingEarningsScenario valuation={valuation} earnings={earnings} />
        : <OperatingScenario valuation={valuation} />}
    </fieldset>
  );
}

/** An earnings sensitivity anchored to the published target and actual filed earnings. */
function OperatingEarningsScenario({ valuation, earnings }: { valuation: Valued; earnings: number }) {
  const defaultMultiple = valuation.fiveYearTarget / earnings;
  const [growth, setGrowth] = useState("0");
  const [multiple, setMultiple, multipleValue] = useExactInput(defaultMultiple);
  const [hurdle, setHurdle, hurdleValue] = useExactInput(valuation.hurdleRate * 100);
  const growthValue = Number(growth);
  const changed = growthValue !== 0 || multipleValue !== defaultMultiple || hurdleValue !== valuation.hurdleRate * 100;
  const valid = growth.trim() && multiple.trim() && hurdle.trim() && Number.isFinite(growthValue) &&
    Number.isFinite(multipleValue) && Number.isFinite(hurdleValue) && growthValue > -100 &&
    multipleValue > 0 && hurdleValue > -100;
  const target = earnings * (1 + growthValue / 100) ** 5 * multipleValue;
  const calculated = target / (1 + hurdleValue / 100) ** 5;
  const value = valid && Number.isFinite(calculated) && calculated > 0
    ? changed ? calculated : valuation.fairValue : null;

  return (
    <section className="card p-5 sm:p-6">
      <h3 className="text-sm font-semibold">{changed ? "Your earnings sensitivity" : "Amber valuation sensitivity"}</h3>
      <details className="mt-1 text-xs text-[var(--text-muted)]"><summary className="cursor-pointer list-none hover:text-[var(--text-primary)]">About this scenario</summary><p className="mt-1.5 max-w-2xl leading-relaxed">
        Filed operating earnings were ${earnings.toFixed(2)} per diluted share, annualized. The starting inputs pair unchanged earnings with the multiple implied by Amber’s five-year target. Adjust them to explore a personal scenario. Amber’s published forecast uses peer growth and valuation signals. This sensitivity interprets its target using hypothetical earnings and a multiple.
      </p></details>
      <div className="mt-4 grid gap-4 sm:grid-cols-3">
        <label className="text-sm">Annual operating earnings per share growth (%)
          <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
            type="number" min="-99.99" step="any" value={growth} onChange={(event) => setGrowth(event.currentTarget.value)} />
        </label>
        <label className="text-sm">Year-five price / operating earnings
          <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
            type="number" min="0" step="any" value={multiple} onChange={(event) => setMultiple(event.currentTarget.value)} />
        </label>
        <label className="text-sm">Annual hurdle (%)
          <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
            type="number" min="-99.99" step="any" value={hurdle} onChange={(event) => setHurdle(event.currentTarget.value)} />
        </label>
      </div>
      <p className="mt-4 text-sm">Estimated value at {valuation.valuationDate}
        <strong className="ml-2">{value === null ? "Unavailable" : `$${value.toFixed(2)} per share`}</strong>
      </p>
      <button type="button" className="mt-3 text-sm text-[var(--amber)] hover:underline"
        onClick={() => { setGrowth("0"); setMultiple(String(defaultMultiple)); setHurdle(String(valuation.hurdleRate * 100)); }}>
        Reset to Amber valuation
      </button>
    </section>
  );
}

function OperatingScenario({ valuation }: { valuation: Valued }) {
  const referenceGrowth = valuation.operating?.referenceRevenueGrowth;
  const [growth, setGrowth, growthValue] = useExactInput((referenceGrowth ?? 0) * 100);
  const [margin, setMargin] = useState("100");
  const [target, setTarget, targetInput] = useExactInput(valuation.fiveYearTarget);
  const [hurdle, setHurdle, hurdleValue] = useExactInput(valuation.hurdleRate * 100);
  const marginValue = Number(margin);
  const targetValue = referenceGrowth === undefined ? targetInput :
    valuation.fiveYearTarget * ((1 + growthValue / 100) / (1 + referenceGrowth)) ** 5 * marginValue / 100;
  const changed = hurdleValue !== valuation.hurdleRate * 100 ||
    (referenceGrowth === undefined ? targetInput !== valuation.fiveYearTarget :
      growthValue !== referenceGrowth * 100 || marginValue !== 100);
  const valid = hurdle.trim() && hurdleValue > -100 && Number.isFinite(hurdleValue) &&
    (referenceGrowth === undefined ? target.trim() : growth.trim() && margin.trim() && growthValue > -100 && marginValue > 0);
  const value = valid && Number.isFinite(targetValue) && targetValue > 0
    ? targetValue / (1 + hurdleValue / 100) ** 5 : null;

  return (
    <section className="card p-5 sm:p-6">
      <h3 className="text-sm font-semibold">{changed ? "Your valuation scenario" : "Amber valuation scenario"}</h3>
      <details className="mt-1 text-xs text-[var(--text-muted)]"><summary className="cursor-pointer list-none hover:text-[var(--text-primary)]">About this scenario</summary><p className="mt-1.5 max-w-2xl leading-relaxed">
        {referenceGrowth === undefined
          ? "Adjust the target or hurdle to explore a personal scenario."
          : "Explore a sensitivity using the filed revenue growth reference and a relative operating margin. The controls scale the published target as a personal scenario."}
      </p></details>
      <div className="mt-4 grid gap-4 sm:grid-cols-3">
        {referenceGrowth === undefined ? (
          <label className="text-sm">Five-year price target ($)
            <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
              type="number" min="0" step="any" value={target} onChange={(event) => setTarget(event.currentTarget.value)} />
          </label>
        ) : (
          <>
            <label className="text-sm">Annual revenue growth (%)
              <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
                type="number" min="-99.99" step="any" value={growth} onChange={(event) => setGrowth(event.currentTarget.value)} />
            </label>
            <label className="text-sm">Relative operating margin (%)
              <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
                type="number" min="0" step="any" value={margin} onChange={(event) => setMargin(event.currentTarget.value)} />
            </label>
          </>
        )}
        <label className="text-sm">Annual hurdle (%)
          <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
            type="number" min="-99.99" step="any" value={hurdle} onChange={(event) => setHurdle(event.currentTarget.value)} />
        </label>
      </div>
      <p className="mt-4 text-sm">Estimated value at {valuation.valuationDate}
        <strong className="ml-2">{value === null ? "Unavailable" : `$${value.toFixed(2)} per share`}</strong>
      </p>
      <button type="button" className="mt-3 text-sm text-[var(--amber)] hover:underline"
        onClick={() => { setGrowth(String((referenceGrowth ?? 0) * 100)); setMargin("100"); setTarget(String(valuation.fiveYearTarget)); setHurdle(String(valuation.hurdleRate * 100)); }}>
        Reset to Amber valuation
      </button>
    </section>
  );
}

function BankScenario({ valuation, bank }: { valuation: Valued; bank: NonNullable<Valued["bank"]> }) {
  const [roe, setRoe, returnPct] = useExactInput(bank.normalizedReturnOnTangibleEquity * 100);
  const [capital, setCapital, capitalValue] = useExactInput(bank.minimumCapitalGrowth * 100);
  const validReturn = roe.trim() !== "" && returnPct >= 0 && returnPct <= 25;
  const estimate = validReturn && capital.trim() ? valueBank({
    tangibleBookPerShare: bank.tangibleBookPerShare,
    normalizedReturnOnTangibleEquity: returnPct / 100,
    payoutRatio: bank.payoutRatio,
    minimumCapitalGrowth: capitalValue / 100,
  }) : null;
  const changed = returnPct !== bank.normalizedReturnOnTangibleEquity * 100 ||
    capitalValue !== bank.minimumCapitalGrowth * 100;

  return (
    <section className="card p-5 sm:p-6">
      <h3 className="text-sm font-semibold">{changed ? "Your bank valuation scenario" : "Amber bank valuation scenario"}</h3>
      <details className="mt-1 text-xs text-[var(--text-muted)]"><summary className="cursor-pointer list-none hover:text-[var(--text-primary)]">About this scenario</summary><p className="mt-1.5 max-w-2xl leading-relaxed">Adjust returns and minimum capital growth. Fair value includes projected distributions and the discounted five-year share price.</p></details>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="text-sm">Return on tangible equity (%)
          <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
            type="number" min="0" max="25" step="any" aria-invalid={!validReturn} value={roe} onChange={(event) => setRoe(event.currentTarget.value)} />
        </label>
        <label className="text-sm">Minimum annual capital growth (%)
          <input className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg)] p-2"
            type="number" min="0" max="20" step="any" value={capital} onChange={(event) => setCapital(event.currentTarget.value)} />
        </label>
      </div>
      {!validReturn && <p role="status" className="mt-2 text-sm">Enter a return on tangible equity between 0% and 25%.</p>}
      <p className="mt-4 text-sm">Estimated value at {valuation.valuationDate}
        <strong className="ml-2">{estimate ? `$${estimate.fairValue.toFixed(2)} per share` : "Unavailable"}</strong>
      </p>
      <button type="button" className="mt-3 text-sm text-[var(--amber)] hover:underline"
        onClick={() => { setRoe(String(bank.normalizedReturnOnTangibleEquity * 100)); setCapital(String(bank.minimumCapitalGrowth * 100)); }}>
        Reset to Amber valuation
      </button>
    </section>
  );
}
