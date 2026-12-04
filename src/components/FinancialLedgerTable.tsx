"use client";

import { FileSpreadsheet } from "lucide-react";
import {
  type ComputedAnnual,
  type PeriodicFilingType,
  formatCurrencyCompact,
  formatPct,
} from "@/lib/finance";
import { exportFinancialLedgerCsv } from "@/lib/export-csv";

interface FinancialLedgerTableProps {
  ticker: string;
  filingType: PeriodicFilingType;
  series: ComputedAnnual[];
  showFcf?: boolean;
  cadence?: "annual" | "quarterly";
  yoyRevByPeriod?: Record<string, number | null>;
}

export function FinancialLedgerTable({
  ticker,
  filingType,
  series,
  showFcf = true,
  cadence = "annual",
  yoyRevByPeriod,
}: FinancialLedgerTableProps) {
  const isQuarterly = cadence === "quarterly";
  return (
    <div className="mt-5">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <h3
          id="ledger-caption"
          className="text-xs font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]"
        >
          {ticker} {isQuarterly ? "Quarterly " : ""}{showFcf ? "Cash Flow & Dilution" : "SBC & Dilution"} Ledger (SEC {filingType !== "10-K" && filingType !== "10-Q" ? filingType : "10-K / 10-Q"})
        </h3>
        <div className="flex items-center gap-3">
          <span className="hidden text-[11px] text-[var(--text-muted)] sm:inline">
            USD, Tabular numerals
          </span>
          <button
            type="button"
            onClick={() => exportFinancialLedgerCsv(ticker, series, showFcf, isQuarterly ? yoyRevByPeriod : undefined)}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            Export CSV
          </button>
        </div>
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-labelledby="ledger-caption"
        className="amber-table-wrapper"
      >
        <table className="amber-table">
          <thead>
            <tr>
              <th scope="col">{isQuarterly ? "Quarter" : "Fiscal Year"}</th>
              <th scope="col">Revenue</th>
              <th scope="col">Op. Cash Flow</th>
              <th scope="col">CapEx</th>
              {showFcf && <th scope="col">Reported FCF</th>}
              <th scope="col">SBC</th>
              {showFcf && <><th scope="col">True FCF</th><th scope="col">True Margin</th></>}
              <th scope="col">Diluted Shares</th>
            </tr>
          </thead>
          <tbody>
            {[...series].reverse().map((row) => {
              const yoy = isQuarterly ? yoyRevByPeriod?.[row.fiscalYear] ?? null : null;
              return (
              <tr key={row.fiscalYear}>
                <th scope="row" className="font-mono-num">
                  {row.fiscalYear}
                </th>
                <td data-label="Revenue" className="font-mono-num">
                  <span>{formatCurrencyCompact(row.revenue)}</span>
                  {yoy !== null && (
                    <span
                      className={`ml-1.5 text-[10px] ${
                        yoy >= 0 ? "text-[var(--positive)]" : "text-[var(--negative)]"
                      }`}
                    >
                      {formatPct(yoy, true, 0)}
                    </span>
                  )}
                </td>
                <td data-label="Op. Cash Flow" className="font-mono-num">
                  {formatCurrencyCompact(row.operatingCashFlow)}
                </td>
                <td
                  data-label="CapEx"
                  className="font-mono-num text-[var(--text-secondary)]"
                >
                  {formatCurrencyCompact(-row.capex)}
                </td>
                {showFcf && <td data-label="Reported FCF" className="font-mono-num">
                  {formatCurrencyCompact(row.reportedFcf)}
                </td>}
                <td
                  data-label="SBC"
                  className="font-mono-num text-[var(--sbc)]"
                >
                  {formatCurrencyCompact(row.sbc)}
                </td>
                {showFcf && (
                  <>
                    <td
                      data-label="True FCF"
                      className={`font-mono-num font-semibold ${
                        row.trueFcf >= 0
                          ? "text-[var(--amber)]"
                          : "text-[var(--negative)]"
                      }`}
                    >
                      {formatCurrencyCompact(row.trueFcf)}
                    </td>
                    <td
                      data-label="True Margin"
                      className="font-mono-num text-[var(--text-secondary)]"
                    >
                      {formatPct(row.revenue > 0 ? row.trueFcfMargin : null)}
                    </td>
                  </>
                )}
                <td data-label="Diluted Shares" className="font-mono-num">
                  {row.dilutedShares.toLocaleString()}M
                  {row.yoyShareChangePct !== null && (
                    <span
                      className={`ml-1.5 text-[11px] ${
                        row.yoyShareChangePct > 0.5
                          ? "text-[var(--negative)]"
                          : row.yoyShareChangePct < -0.5
                            ? "text-[var(--positive)]"
                            : "text-[var(--text-muted)]"
                      }`}
                    >
                      {formatPct(row.yoyShareChangePct, true)}
                    </span>
                  )}
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
