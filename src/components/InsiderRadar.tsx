"use client";

import { ShortDate } from "@/components/ShortDate";
import { useState } from "react";
import { ArrowDownRight, ArrowLeftRight, ArrowUpRight } from "lucide-react";
import { formatCurrencyCompact, formatSharePrice } from "@/lib/finance";
import { formatInsiderName, formatInsiderShares, formatInsiderTitle } from "@/lib/insider-format";

export interface InsiderTradeItem {
  id: string;
  filingDate: string;
  insiderName: string;
  insiderTitle: string;
  transactionType: "Buy" | "Sell";
  shares: number;
  pricePerShare: number;
  totalValue: number; // $M
  accessionNumber: string;
}

interface InsiderRadarProps {
  ticker: string;
  trades: InsiderTradeItem[];
}

export function InsiderRadar({ ticker, trades }: InsiderRadarProps) {
  const [typeFilter, setTypeFilter] = useState<"all" | "Buy" | "Sell">("all");

  const buyTrades = trades.filter((t) => t.transactionType === "Buy");
  const sellTrades = trades.filter((t) => t.transactionType === "Sell");
  const totalBuys = buyTrades.reduce((s, t) => s + t.totalValue, 0);
  const totalSells = sellTrades.reduce((s, t) => s + t.totalValue, 0);
  const netFlow = totalBuys - totalSells;

  const visibleTrades =
    typeFilter === "all"
      ? trades
      : trades.filter((t) => t.transactionType === typeFilter);

  return (
    <div className="space-y-5">
      {/* Summary strip doubles as the Buy / Sell filter */}
      <div role="group" aria-label="Filter insider trades"
        className="grid grid-cols-3 gap-px overflow-hidden rounded-[0.625rem] bg-[var(--border)] shadow-[0_0_0_1px_var(--border)]">
        {(
          [
            { id: "all", label: "Net flow", count: trades.length, value: netFlow, Icon: ArrowLeftRight,
              tone: netFlow > 0 ? "text-[var(--positive)]" : netFlow < 0 ? "text-[var(--sbc)]" : "text-[var(--text-secondary)]" },
            { id: "Buy", label: "Buys", count: buyTrades.length, value: totalBuys, Icon: ArrowUpRight, tone: "text-[var(--positive)]" },
            { id: "Sell", label: "Sales", count: sellTrades.length, value: totalSells, Icon: ArrowDownRight, tone: "text-[var(--text-primary)]" },
          ] as const
        ).map(({ id, label, count, value, Icon, tone }) => {
          const active = typeFilter === id;
          return (
            <button
              key={id}
              type="button"
              aria-pressed={active}
              disabled={trades.length === 0}
              onClick={() => setTypeFilter(active && id !== "all" ? "all" : id)}
              className={`px-4 py-3.5 text-left transition-colors cursor-pointer disabled:cursor-default sm:px-5 ${
                active ? "bg-[var(--surface-subtle)]" : "bg-[var(--surface)] hover:bg-[var(--surface-subtle)]/60"
              }`}
            >
              <span className="flex items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
                <span className="inline-flex items-center gap-1">
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  {label}
                </span>
                <span className="font-mono-num text-[var(--text-muted)]">{count}</span>
              </span>
              <span className={`font-mono-num mt-1 block text-xl font-semibold ${tone}`}>
                {id === "all" && value > 0 ? "+" : ""}
                {value === 0 ? "$0" : formatCurrencyCompact(value)}
              </span>
            </button>
          );
        })}
      </div>

      {/* Table or Empty State */}
      {visibleTrades.length === 0 ? (
        <div className="card p-8 text-center">
          <div className="text-sm font-medium text-[var(--text-primary)]">
            {trades.length === 0
              ? `No recent open-market Form 4 filings for ${ticker}`
              : `No ${typeFilter === "Buy" ? "open-market purchases" : "open-market sales"} recorded for ${ticker}`}
          </div>
        </div>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-label={`${ticker} SEC Form 4 insider transactions`}
          className="amber-table-wrapper"
        >
          <table className="amber-table">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col" className="!text-left">
                  Insider
                </th>
                <th scope="col">Type</th>
                <th scope="col">Shares</th>
                <th scope="col">Avg Price</th>
                <th scope="col">Value</th>
              </tr>
            </thead>
            <tbody>
              {visibleTrades.map((t) => (
                <tr key={t.id}>
                  <th scope="row" className="font-mono-num">
                    <ShortDate iso={t.filingDate} />
                  </th>
                  <td data-label="Insider" className="!text-left">
                    <div className="text-right sm:text-left">
                      <div className="font-medium text-[var(--text-primary)]">
                        {formatInsiderName(t.insiderName)}
                      </div>
                      <div className="text-2xs text-[var(--text-muted)]">
                        {formatInsiderTitle(t.insiderTitle)}
                      </div>
                    </div>
                  </td>
                  <td data-label="Type">
                    <span
                      className={`inline-flex rounded-lg px-2 py-0.5 text-2xs font-semibold ${
                        t.transactionType === "Buy"
                          ? "bg-[var(--surface-subtle)] text-[var(--positive)]"
                          : "bg-[var(--amber-soft)] text-[var(--sbc)]"
                      }`}
                    >
                      {t.transactionType}
                    </span>
                  </td>
                  <td data-label="Shares" className="font-mono-num">
                    {formatInsiderShares(t.shares)}
                  </td>
                  <td data-label="Avg Price" className="font-mono-num">
                    {formatSharePrice(t.pricePerShare)}
                  </td>
                  <td
                    data-label="Value"
                    className={`font-mono-num font-semibold ${
                      t.transactionType === "Buy"
                        ? "text-[var(--positive)]"
                        : "text-[var(--text-primary)]"
                    }`}
                  >
                    {formatCurrencyCompact(t.totalValue)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
