"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { formatCurrencyCompact, formatPct } from "@/lib/finance";

export interface SectorTableRow {
  ticker: string;
  name: string;
  marketCap: number;
  trueFcf: number | null;
  trueFcfMargin: number | null;
  sbcPctRevenue: number;
  salesGrowth: number | null;
  netDilutionCagr: number | null;
  impliedCagr: number | null;
}

type SortKey = Exclude<keyof SectorTableRow, "ticker" | "name">;

const columns: { key: SortKey; label: string; tip: string }[] = [
  { key: "marketCap", label: "Mkt Cap", tip: "Market capitalization" },
  { key: "trueFcf", label: "True FCF", tip: "Operating cash flow less capital spending and stock compensation" },
  { key: "trueFcfMargin", label: "True FCF %", tip: "True FCF as a share of revenue" },
  { key: "sbcPctRevenue", label: "Stock Comp %", tip: "Stock-based compensation as a share of revenue" },
  { key: "salesGrowth", label: "Revenue Growth", tip: "Annualized fiscal revenue growth" },
  { key: "netDilutionCagr", label: "Share Chg (4Y)", tip: "Annualized change in diluted shares over four years; negative means buybacks" },
  { key: "impliedCagr", label: "Priced-In Growth", tip: "Annual revenue growth over ten years implied by the latest close" },
];

export function SectorTable({ sector, rows }: { sector: string; rows: SectorTableRow[] }) {
  const [sortKey, setSortKey] = useState<SortKey>("marketCap");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const sorted = useMemo(() => {
    const sign = sortDir === "desc" ? -1 : 1;
    // Missing values sort last in either direction, so unavailable figures never lead the table.
    return [...rows].sort((a, b) => {
      const x = a[sortKey], y = b[sortKey];
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return (x - y) * sign || b.marketCap - a.marketCap;
    });
  }, [rows, sortKey, sortDir]);

  function toggleSort(key: SortKey) {
    if (key === sortKey) setSortDir(sortDir === "desc" ? "asc" : "desc");
    else {
      setSortKey(key);
      setSortDir("desc");
    }
  }

  return (
    <section className="@container/sector mt-7">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">
          {sector} companies ({rows.length})
        </h2>
        <select
          aria-label="Sort companies"
          value={`${sortKey}:${sortDir}`}
          onChange={(e) => {
            const [key, dir] = e.target.value.split(":") as [SortKey, "asc" | "desc"];
            setSortKey(key);
            setSortDir(dir);
          }}
          className="h-8 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-0 text-xs text-[var(--text-secondary)] focus:border-[var(--amber-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--amber-border)] @min-[640px]/sector:hidden"
        >
          {columns.flatMap(({ key, label }) => (["desc", "asc"] as const).map((dir) => (
            <option key={`${key}:${dir}`} value={`${key}:${dir}`}>
              {label} ({dir === "desc" ? "High to low" : "Low to high"})
            </option>
          )))}
        </select>
      </div>
      <div className="amber-table-wrapper">
        <table className="amber-table">
          <thead>
            <tr>
              <th scope="col">Company</th>
              {columns.map(({ key, label, tip }) => {
                const active = key === sortKey;
                return (
                  <th key={key} scope="col" aria-sort={active ? (sortDir === "desc" ? "descending" : "ascending") : "none"}>
                    <button
                      type="button"
                      onClick={() => toggleSort(key)}
                      title={tip}
                      className={`inline-flex items-center gap-1 transition-colors cursor-pointer ${active ? "font-semibold text-[var(--text-primary)]" : "hover:text-[var(--text-primary)]"}`}
                    >
                      {label}
                      {active && (sortDir === "desc" ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {sorted.map((c) => (
              <tr key={c.ticker} className="cv-row">
                <th scope="row">
                  <Link href={`/t/${c.ticker}`} prefetch={false} className="inline-flex items-center gap-2 hover:text-[var(--amber)]">
                    <span className="font-mono-num w-12 font-semibold text-[var(--text-primary)]">{c.ticker}</span>
                    <span className="font-medium text-[var(--text-primary)]">{c.name}</span>
                  </Link>
                </th>
                <td data-label="Mkt Cap" className="font-mono-num">{formatCurrencyCompact(c.marketCap)}</td>
                <td
                  data-label="True FCF"
                  className={`font-mono-num font-semibold ${
                    c.trueFcf === null ? "text-[var(--text-muted)]" : c.trueFcf >= 0 ? "text-[var(--amber)]" : "text-[var(--negative)]"
                  }`}
                >
                  {c.trueFcf === null ? "N/A" : formatCurrencyCompact(c.trueFcf)}
                </td>
                <td data-label="True FCF %" className="font-mono-num">{formatPct(c.trueFcfMargin)}</td>
                <td data-label="Stock Comp %" className="font-mono-num text-[var(--sbc)]">{formatPct(c.sbcPctRevenue)}</td>
                <td data-label="Revenue Growth" className="font-mono-num">{formatPct(c.salesGrowth)}</td>
                <td
                  data-label="Share Chg (4Y)"
                  className={`font-mono-num ${
                    c.netDilutionCagr === null ? "text-[var(--text-muted)]" : c.netDilutionCagr > 1.5 ? "text-[var(--negative)]" : c.netDilutionCagr < -0.5 ? "text-[var(--positive)]" : "text-[var(--text-secondary)]"
                  }`}
                >
                  {formatPct(c.netDilutionCagr, true)}
                </td>
                <td data-label="Priced-In Growth" className="font-mono-num font-medium">{formatPct(c.impliedCagr)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
