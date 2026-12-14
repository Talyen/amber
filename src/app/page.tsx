import type { Metadata } from "next";
import Link from "next/link";
import { AMBER_HOME_TITLE, AMBER_PRODUCT_TERMS } from "@/lib/agent-readiness";
import { SignalIndex } from "@/components/SignalIndex";
import { SITE_URL } from "@/lib/site";
import {
  getInsiderBuySummaries,
  getMaterialEventSummaries,
  getSearchIndex,
} from "@/data/repository";
import { toExploreEntry } from "@/data/search-index";

export const revalidate = 86400;

export const metadata: Metadata = {
  title: { absolute: AMBER_HOME_TITLE },
  keywords: AMBER_PRODUCT_TERMS,
  alternates: {
    canonical: `${SITE_URL}/`,
  },
};

export default async function HomePage() {
  const [entries, insiderBuySummaries, materialEventSummaries] = await Promise.all([
    getSearchIndex(),
    getInsiderBuySummaries(),
    getMaterialEventSummaries(),
  ]);

  return (
    <SignalIndex
      footerDisclosure={<HomepageAboutDisclosure />}
      entries={entries.map(toExploreEntry)}
      insiderBuySummaries={insiderBuySummaries}
      materialEventSummaries={materialEventSummaries}
    />
  );
}

function HomepageAboutDisclosure() {
  const linkClass = "underline decoration-[var(--border-strong)] underline-offset-2 hover:text-[var(--text-primary)]";
  return (
    <details className="mt-16 border-t border-[var(--border)] pt-4 text-xs text-[var(--text-secondary)]">
      <summary className="cursor-pointer select-none font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]">
        About Amber — SEC filings, True Free Cash Flow &amp; public API
      </summary>
      <div className="mt-3 max-w-3xl space-y-2 leading-relaxed">
        <p>
          Amber is a free stock screener for fundamental research on US-listed companies using official SEC EDGAR financial statements and disclosures. Compare companies on True Free Cash Flow (operating cash flow minus capital expenditures and stock-based compensation), four-year diluted share changes, and Reverse DCF implied growth—or put up to five tickers side by side in{" "}
          <Link href="/compare" className={linkClass}>company comparison</Link>.
        </p>
        <p>
          Banks and insurers switch to tangible book value and ROTCE, while REITs switch to FFO. Browse filing risk-factor diffs and Form 4 insider buys in the{" "}
          <Link href="/feed" className={linkClass}>signal feed</Link>, read the full methodology on{" "}
          <Link href="/about" className={linkClass}>About</Link>, or query the keyless{" "}
          <Link href="/docs" className={linkClass}>REST API</Link> and{" "}
          <Link href="/mcp" className={linkClass}>MCP server</Link>.
        </p>
      </div>
    </details>
  );
}
