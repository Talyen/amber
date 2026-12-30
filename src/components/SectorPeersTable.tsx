"use client";

import Link from "next/link";
import { Quiet } from "@/components/Quiet";
import { GitCompareArrows } from "lucide-react";
import type { SearchIndexEntry, SectorPeer } from "@/data/search-index";
import type { SectorBenchmark } from "@/data/repository";
import {
  formatCurrencyCompact,
  formatPct,
  isFinancialInstitution,
  isReit,
} from "@/lib/finance";

export interface CurrentCompanyPeerRow {
  ticker: string;
  name: string;
  sector: string;
  valuationBusiness?: SearchIndexEntry["valuationBusiness"];
  marketCap: number;
  revenueCagr: number;
  trueFcfMargin: number | null;
  sbcPctRevenue: number;
  netDilutionCagr: number | null;
  roic: number | null;
  priceToTbv?: number | null;
  rotcePct?: number | null;
  priceToFfo?: number | null;
  shareholderYieldPct?: number | null;
}

interface SectorPeersTableProps {
  current: CurrentCompanyPeerRow;
  peers: SectorPeer[];
  sectorBenchmark?: SectorBenchmark | null;
}

export function SectorPeersTable({
  current,
  peers,
  sectorBenchmark = null,
}: SectorPeersTableProps) {
  if (peers.length === 0) return null;

  const isReitCompany = isReit(current);
  const isBankOrFin = !isReitCompany && isFinancialInstitution(current);

  const compareTickers = [current.ticker, ...peers.slice(0, 3).map((p) => p.ticker)];
  const rows: Array<{
    ticker: string;
    name: string;
    isCurrent: boolean;
    marketCap: number;
    revenueCagr: number | null;
    trueFcfMargin: number | null;
    sbcPctRevenue: number;
    netDilutionCagr: number | null;
    roic: number | null;
    priceToTbv: number | null;
    rotcePct: number | null;
    priceToFfo: number | null;
    shareholderYieldPct: number | null;
  }> = [
    {
      ticker: current.ticker,
      name: current.name,
      isCurrent: true,
      marketCap: current.marketCap,
      revenueCagr: current.revenueCagr,
      trueFcfMargin: current.trueFcfMargin,
      sbcPctRevenue: current.sbcPctRevenue,
      netDilutionCagr: current.netDilutionCagr,
      roic: current.roic,
      priceToTbv: current.priceToTbv ?? null,
      rotcePct: current.rotcePct ?? null,
      priceToFfo: current.priceToFfo ?? null,
      shareholderYieldPct: current.shareholderYieldPct ?? null,
    },
    ...peers.map((peer) => ({ ...peer, isCurrent: false })),
  ];

  function bestValue(
    getter: (row: (typeof rows)[number]) => number | null,
    direction: "max" | "min",
  ): number | null {
    const vals = rows.map(getter).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (vals.length < 2) return null;
    return direction === "max" ? Math.max(...vals) : Math.min(...vals);
  }

  const bestRevCagr = bestValue((r) => r.revenueCagr, "max");
  const bestTrueFcf = bestValue((r) => r.trueFcfMargin, "max");
  const bestSbc = bestValue((r) => r.sbcPctRevenue, "min");
  const bestDilution = bestValue((r) => r.netDilutionCagr, "min");
  const bestRoic = bestValue((r) => r.roic, "max");
  const bestPriceToFfo = bestValue((r) => r.priceToFfo, "min");
  const bestPriceToTbv = bestValue((r) => r.priceToTbv, "min");
  const bestRotce = bestValue((r) => r.rotcePct, "max");
  const bestShYield = bestValue((r) => r.shareholderYieldPct, "max");

  function cellTone(
    val: number | null,
    best: number | null,
    currentVal: number | null,
    direction: "max" | "min",
    isCurrent: boolean,
  ): string {
    if (val === null) return "text-[var(--text-muted)]";
    if (best !== null && val === best) {
      return "font-semibold text-[var(--positive)]";
    }
    if (!isCurrent && currentVal !== null) {
      const beatsCurrent = direction === "max" ? val > currentVal : val < currentVal;
      if (beatsCurrent) return "text-[var(--text-primary)]";
      return "text-[var(--text-muted)]";
    }
    return "";
  }

  return (
    <section className="card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-[var(--text-primary)]" title={`Green marks the strongest figure in each column; dimmed figures trail ${current.ticker}`}>
            {current.sector} peers
          </h3>
        </div>
        <Link
          prefetch={false}
          href={`/compare?t=${compareTickers.join(",")}`}
          rel="nofollow"
          className="btn-pill"
        >
          <GitCompareArrows className="h-3.5 w-3.5" aria-hidden="true" />
          Compare
        </Link>
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-label={`${current.sector} peer comparison`}
        className="amber-table-wrapper mt-3.5"
      >
        <table className="amber-table amber-table--scroll">
          <thead>
            <tr>
              <th scope="col">Company</th>
              <th scope="col">Mkt Cap</th>
              <th scope="col">Rev CAGR</th>
              {isReitCompany ? (
                <>
                  <th scope="col">Price / FFO</th>
                  <th scope="col">Sh. Yield</th>
                  <th scope="col">Share Chg</th>
                </>
              ) : isBankOrFin ? (
                <>
                  <th scope="col">P/TBV</th>
                  <th scope="col">ROTCE</th>
                  <th scope="col">Sh. Yield</th>
                  <th scope="col">Share Chg</th>
                </>
              ) : (
                <>
                  <th scope="col">True FCF %</th>
                  <th scope="col">Stock Comp %</th>
                  <th scope="col">Share Chg</th>
                  <th scope="col">ROIC</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.ticker}
                className={row.isCurrent ? "[&>*]:!bg-[var(--surface-subtle)]" : undefined}
              >
                <th scope="row">
                  {row.isCurrent ? (
                    <div className="inline-flex items-center gap-2">
                      <span className="font-mono-num w-12 font-semibold text-[var(--text-primary)]">
                        {row.ticker}
                      </span>
                      <span className="truncate font-semibold text-[var(--text-primary)]">
                        {row.name}
                      </span>
                    </div>
                  ) : (
                    <Link
                      href={`/t/${row.ticker}`}
                      prefetch={false}
                      className="group inline-flex items-center gap-2 hover:text-[var(--amber)]"
                    >
                      <span className="font-mono-num w-12 font-semibold text-[var(--text-primary)]">
                        {row.ticker}
                      </span>
                      <span className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                        {row.name}
                      </span>
                    </Link>
                  )}
                </th>
                <td data-label="Mkt Cap" className="font-mono-num">
                  {formatCurrencyCompact(row.marketCap)}
                </td>
                <td
                  data-label="Rev CAGR"
                  className={`font-mono-num ${cellTone(row.revenueCagr, bestRevCagr, current.revenueCagr, "max", row.isCurrent)}`}
                >
                  <Quiet>{formatPct(row.revenueCagr, true)}</Quiet>
                </td>
                {isReitCompany ? (
                  <>
                    <td
                      data-label="Price / FFO"
                      className={`font-mono-num ${cellTone(row.priceToFfo, bestPriceToFfo, current.priceToFfo ?? null, "min", row.isCurrent)}`}
                    >
                      <Quiet>{row.priceToFfo !== null ? `${row.priceToFfo.toFixed(1)}×` : "N/A"}</Quiet>
                    </td>
                    <td
                      data-label="Shareholder Yield"
                      className={`font-mono-num ${cellTone(row.shareholderYieldPct, bestShYield, current.shareholderYieldPct ?? null, "max", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.shareholderYieldPct, true)}</Quiet>
                    </td>
                    <td
                      data-label="Dilution (4Y)"
                      className={`font-mono-num ${cellTone(row.netDilutionCagr, bestDilution, current.netDilutionCagr, "min", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.netDilutionCagr, true)}</Quiet>
                    </td>
                  </>
                ) : isBankOrFin ? (
                  <>
                    <td
                      data-label="P/TBV"
                      className={`font-mono-num ${cellTone(row.priceToTbv, bestPriceToTbv, current.priceToTbv ?? null, "min", row.isCurrent)}`}
                    >
                      <Quiet>{row.priceToTbv !== null ? `${row.priceToTbv.toFixed(2)}×` : "N/A"}</Quiet>
                    </td>
                    <td
                      data-label="ROTCE"
                      className={`font-mono-num ${cellTone(row.rotcePct, bestRotce, current.rotcePct ?? null, "max", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.rotcePct)}</Quiet>
                    </td>
                    <td
                      data-label="Shareholder Yield"
                      className={`font-mono-num ${cellTone(row.shareholderYieldPct, bestShYield, current.shareholderYieldPct ?? null, "max", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.shareholderYieldPct, true)}</Quiet>
                    </td>
                    <td
                      data-label="Dilution (4Y)"
                      className={`font-mono-num ${cellTone(row.netDilutionCagr, bestDilution, current.netDilutionCagr, "min", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.netDilutionCagr, true)}</Quiet>
                    </td>
                  </>
                ) : (
                  <>
                    <td
                      data-label="True FCF Margin"
                      className={`font-mono-num ${cellTone(row.trueFcfMargin, bestTrueFcf, current.trueFcfMargin, "max", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.trueFcfMargin)}</Quiet>
                    </td>
                    <td
                      data-label="SBC / Rev"
                      className={`font-mono-num ${cellTone(row.sbcPctRevenue, bestSbc, current.sbcPctRevenue, "min", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.sbcPctRevenue)}</Quiet>
                    </td>
                    <td
                      data-label="Dilution (4Y)"
                      className={`font-mono-num ${cellTone(row.netDilutionCagr, bestDilution, current.netDilutionCagr, "min", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.netDilutionCagr, true)}</Quiet>
                    </td>
                    <td
                      data-label="ROIC"
                      className={`font-mono-num ${cellTone(row.roic, bestRoic, current.roic, "max", row.isCurrent)}`}
                    >
                      <Quiet>{formatPct(row.roic)}</Quiet>
                    </td>
                  </>
                )}
              </tr>
            ))}

            {!isReitCompany && !isBankOrFin && sectorBenchmark && (
              <tr className="border-t border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]">
                <th scope="row" className="!bg-[var(--surface-subtle)] text-xs font-semibold text-[var(--text-secondary)]">
                  Sector median <span className="font-normal text-[var(--text-muted)]">of {sectorBenchmark.count}</span>
                </th>
                <td aria-label="Not computed" />
                <td aria-label="Not computed" />
                <td data-label="True FCF Margin" className="font-mono-num font-semibold">
                  <Quiet>{formatPct(sectorBenchmark.medianTrueFcfMargin)}</Quiet>
                </td>
                <td data-label="SBC / Rev" className="font-mono-num">
                  <Quiet>{formatPct(sectorBenchmark.medianSbcPctRevenue)}</Quiet>
                </td>
                <td aria-label="Not computed" />
                <td aria-label="Not computed" />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
