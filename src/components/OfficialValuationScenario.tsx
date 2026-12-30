"use client";

import { useState, useSyncExternalStore } from "react";
import { ShortDate } from "@/components/ShortDate";
import { formatPct, formatSharePrice } from "@/lib/finance";
import { valueBank } from "@/lib/bank-valuation/model";
import { solveFiveYearIrr } from "@/lib/operating-valuation/nuanced-operating-model";
import type { OfficialValuation } from "@/lib/official-valuation";
import { UpsidePill } from "@/components/UpsidePill";

type Valued = Extract<OfficialValuation, { status: "valued" }>;

const subscribeToHydration = () => () => {};

/** A numeric input shown rounded, whose value stays exact until the user edits it. */
function useExactInput(exact: number) {
  const shown = String(Number(exact.toFixed(2)));
  const [text, setText] = useState(shown);
  return [text, setText, text === shown ? exact : Number(text)] as const;
}

/**
 * One assumption: label and editable value on a line, a slider beneath.
 * The number field is the accessible control; the slider is a pointer shortcut for it.
 */
function AssumptionField({
  label,
  shortLabel,
  text,
  onChange,
  min,
  max,
  step,
  suffix,
  invalid,
}: {
  label: string;
  /** Visible label when the full accessible name is too long for the column. */
  shortLabel?: string;
  text: string;
  onChange: (next: string) => void;
  min: number;
  max: number;
  step: number;
  suffix?: string;
  invalid?: boolean;
}) {
  const numeric = Number(text);
  const sliderValue = Number.isFinite(numeric) ? Math.min(max, Math.max(min, numeric)) : min;
  const progress = `${((sliderValue - min) / (max - min)) * 100}%`;
  return (
    <div>
      <label className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-[var(--text-secondary)]">
        <span>{shortLabel ?? label}</span>
        <span className="inline-flex items-baseline gap-0.5">
          <input
            className="font-mono-num w-20 rounded-lg bg-transparent px-1 py-0.5 text-right text-sm font-semibold text-[var(--text-primary)] outline-none focus-visible:bg-[var(--surface-subtle)]"
            type="number"
            aria-label={label}
            min={min}
            step="any"
            aria-invalid={invalid || undefined}
            value={text}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
          {suffix && <span className="text-sm text-[var(--text-muted)]">{suffix}</span>}
        </span>
      </label>
      <input
        type="range"
        aria-hidden="true"
        tabIndex={-1}
        min={min}
        max={max}
        step={step}
        value={sliderValue}
        onChange={(event) => onChange(event.currentTarget.value)}
        className="amber-range mt-1.5"
        style={{ "--range-progress": progress } as React.CSSProperties}
      />
    </div>
  );
}

function ScenarioResult({
  valuation,
  value,
  impliedIrr,
  changed,
  onReset,
}: {
  valuation: Valued;
  value: number | null;
  impliedIrr?: number | null;
  changed: boolean;
  onReset: () => void;
}) {
  return (
    <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-4">
      <p aria-live="polite" className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-[var(--text-secondary)]">
        <span>Value at <ShortDate iso={valuation.valuationDate} /></span>
        <strong className="font-mono-num text-xl font-semibold text-[var(--text-primary)]">
          {value === null ? "Unavailable" : `${formatSharePrice(value)} per share`}
        </strong>
        {impliedIrr != null && Number.isFinite(impliedIrr) && (
          <span className="font-mono-num text-xs text-[var(--text-secondary)]">
            Implied 5-yr IRR {impliedIrr < 0 ? "−" : ""}{formatPct(Math.abs(impliedIrr) * 100)}/yr
          </span>
        )}
        {changed && value !== null && (
          <span className="inline-flex items-center gap-1.5 text-xs">
            <UpsidePill pct={(value / valuation.fairValue - 1) * 100} /> vs estimate
          </span>
        )}
      </p>
      <button
        type="button"
        className="btn-pill"
        disabled={!changed}
        onClick={onReset}
      >
        Reset assumptions
      </button>
    </div>
  );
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

function ScenarioCard({ title, about, children }: { title: string; about: string; children: React.ReactNode }) {
  return (
    <section className="card p-5 sm:p-6">
      <h3 className="text-base font-semibold" title={about}>{title}</h3>
      {children}
    </section>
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
  const impliedIrr = value !== null && target > 0
    ? solveFiveYearIrr(valuation.comparison.price, [], target)
    : null;

  return (
    <ScenarioCard
      title={changed ? "Your scenario" : "Adjust the assumptions"}
      about={`Filed operating earnings were ${formatSharePrice(earnings)} per diluted share, annualized. The sliders start at 0% growth and the multiple that reproduces Amber’s five-year target.`}
    >
      <div className="mt-5 grid gap-6 sm:grid-cols-3">
        <AssumptionField label="Annual operating earnings per share growth (%)" shortLabel="Earnings growth / yr" text={growth} onChange={setGrowth}
          min={-20} max={40} step={0.5} suffix="%" />
        <AssumptionField label="Year-five price / operating earnings" shortLabel="Year-5 price / operating earnings" text={multiple} onChange={setMultiple}
          min={5} max={Math.max(60, Math.ceil(defaultMultiple * 1.5))} step={0.5} suffix="×" />
        <AssumptionField label="Annual hurdle (%)" shortLabel="Hurdle rate" text={hurdle} onChange={setHurdle}
          min={4} max={20} step={0.5} suffix="%" />
      </div>
      <ScenarioResult valuation={valuation} value={value} impliedIrr={impliedIrr} changed={changed}
        onReset={() => { setGrowth("0"); setMultiple(String(Number(defaultMultiple.toFixed(2)))); setHurdle(String(Number((valuation.hurdleRate * 100).toFixed(2)))); }} />
    </ScenarioCard>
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
  const impliedIrr = value !== null && targetValue > 0
    ? solveFiveYearIrr(valuation.comparison.price, [], targetValue)
    : null;
  const roundedText = (n: number) => String(Number(n.toFixed(2)));

  return (
    <ScenarioCard
      title={changed ? "Your scenario" : "Adjust the assumptions"}
      about={referenceGrowth === undefined
        ? "Adjust the target or hurdle to explore a personal scenario."
        : "Uses the filed revenue growth reference and a relative operating margin to scale the published target."}
    >
      <div className="mt-5 grid gap-6 sm:grid-cols-3">
        {referenceGrowth === undefined ? (
          <AssumptionField label="Five-year price target ($)" shortLabel="Year-5 price target" text={target} onChange={setTarget}
            min={0} max={Math.ceil(valuation.fiveYearTarget * 3)} step={1} />
        ) : (
          <>
            <AssumptionField label="Annual revenue growth (%)" shortLabel="Revenue growth / yr" text={growth} onChange={setGrowth}
              min={-20} max={Math.max(40, Math.ceil(referenceGrowth * 200))} step={0.5} suffix="%" />
            <AssumptionField label="Relative operating margin (%)" shortLabel="Operating margin vs today" text={margin} onChange={setMargin}
              min={50} max={150} step={1} suffix="%" />
          </>
        )}
        <AssumptionField label="Annual hurdle (%)" shortLabel="Hurdle rate" text={hurdle} onChange={setHurdle}
          min={4} max={20} step={0.5} suffix="%" />
      </div>
      <ScenarioResult valuation={valuation} value={value} impliedIrr={impliedIrr} changed={changed}
        onReset={() => { setGrowth(roundedText((referenceGrowth ?? 0) * 100)); setMargin("100"); setTarget(roundedText(valuation.fiveYearTarget)); setHurdle(roundedText(valuation.hurdleRate * 100)); }} />
    </ScenarioCard>
  );
}

function BankScenario({ valuation, bank }: { valuation: Valued; bank: NonNullable<Valued["bank"]> }) {
  const [roe, setRoe, returnPct] = useExactInput(bank.normalizedReturnOnTangibleEquity * 100);
  const [capital, setCapital, capitalValue] = useExactInput(bank.minimumCapitalGrowth * 100);
  const publishedPersistence = String(Math.round((bank.franchiseRotcePersistence ?? 0) * 100));
  const [persistence, setPersistence] = useState(publishedPersistence);
  const [buybackShare, setBuybackShare] = useState("0");
  const persistenceValue = Number(persistence);
  const buybackShareValue = Number(buybackShare);
  const validReturn = roe.trim() !== "" && returnPct >= 0 && returnPct <= 25;
  const validExtras = persistence.trim() !== "" && Number.isFinite(persistenceValue) && persistenceValue >= 0 && persistenceValue <= 100 &&
    buybackShare.trim() !== "" && Number.isFinite(buybackShareValue) && buybackShareValue >= 0 && buybackShareValue <= 100;
  const estimate = validReturn && capital.trim() && validExtras ? valueBank({
    tangibleBookPerShare: bank.tangibleBookPerShare,
    normalizedReturnOnTangibleEquity: returnPct / 100,
    payoutRatio: bank.payoutRatio,
    minimumCapitalGrowth: capitalValue / 100,
    // Books published before bank-equity-v3 carry no persistence and replay their original schedule.
    franchiseRotcePersistence: persistence === publishedPersistence ? bank.franchiseRotcePersistence : persistenceValue / 100,
    buybackShareOfPayout: buybackShareValue / 100,
    currentPricePerShare: valuation.comparison.price,
  }) : null;
  const impliedIrr = estimate
    ? solveFiveYearIrr(valuation.comparison.price, estimate.projectedDistributionsPerShare, estimate.fiveYearTarget)
    : null;
  const changed = returnPct !== bank.normalizedReturnOnTangibleEquity * 100 ||
    capitalValue !== bank.minimumCapitalGrowth * 100 ||
    persistence !== publishedPersistence ||
    buybackShareValue !== 0;
  const roundedText = (n: number) => String(Number(n.toFixed(2)));

  return (
    <ScenarioCard
      title={changed ? "Your bank scenario" : "Adjust the assumptions"}
      about="Fair value includes projected distributions and the discounted five-year share price."
    >
      <div className="mt-5 grid gap-6 sm:grid-cols-2">
        <AssumptionField label="Return on tangible equity (%)" shortLabel="Return on tangible equity" text={roe} onChange={setRoe}
          min={0} max={25} step={0.25} suffix="%" invalid={!validReturn} />
        <AssumptionField label="Minimum annual capital growth (%)" shortLabel="Capital growth / yr" text={capital} onChange={setCapital}
          min={0} max={20} step={0.25} suffix="%" />
        <AssumptionField label="Franchise ROTCE persistence (%)" shortLabel="Franchise ROTCE persistence" text={persistence} onChange={setPersistence}
          min={0} max={100} step={5} suffix="%" />
        <AssumptionField label="Buyback share of payout (%)" shortLabel="Buyback share of payout" text={buybackShare} onChange={setBuybackShare}
          min={0} max={100} step={5} suffix="%" />
      </div>
      {!validReturn && <p role="status" className="mt-3 text-sm text-[var(--negative)]">Enter a return on tangible equity between 0% and 25%.</p>}
      <ScenarioResult valuation={valuation} value={estimate ? estimate.fairValue : null} impliedIrr={impliedIrr} changed={changed}
        onReset={() => {
          setRoe(roundedText(bank.normalizedReturnOnTangibleEquity * 100));
          setCapital(roundedText(bank.minimumCapitalGrowth * 100));
          setPersistence(publishedPersistence);
          setBuybackShare("0");
        }} />
    </ScenarioCard>
  );
}
