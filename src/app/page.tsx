import type { Metadata } from "next";
import Link from "next/link";
import { AMBER_HOME_TITLE, AMBER_PRODUCT_TERMS } from "@/lib/agent-readiness";
import { RssFeedBanner } from "@/components/RssFeedBanner";
import { SignalIndex } from "@/components/SignalIndex";
import { SITE_NAME, SITE_TAGLINE, SITE_URL } from "@/lib/site";
import {
  getInsiderBuySummaries,
  getMaterialEventSummaries,
  getSearchIndex,
} from "@/data/repository";
import { toExploreEntry } from "@/data/search-index";
import { featuredTickers } from "@/lib/financial-trends";
import { DISCOVERY_LENSES } from "@/lib/insights";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: { absolute: AMBER_HOME_TITLE },
  keywords: AMBER_PRODUCT_TERMS,
  alternates: {
    canonical: `${SITE_URL}/`,
  },
};

// One object with a shared @context and an @graph: readers that expect a single JSON-LD object
// (some browser extensions) throw on a top-level array.
const homeStructuredDataJsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "SoftwareApplication",
      name: SITE_NAME,
      applicationCategory: "FinanceApplication",
      operatingSystem: "Web",
      url: SITE_URL,
      description: SITE_TAGLINE,
      keywords: AMBER_PRODUCT_TERMS,
      offers: {
        "@type": "Offer",
        price: "0",
        priceCurrency: "USD",
      },
    },
    {
      "@type": "WebSite",
      name: SITE_NAME,
      url: SITE_URL,
      description: SITE_TAGLINE,
      potentialAction: {
        "@type": "SearchAction",
        target: `${SITE_URL}/?q={search_term_string}`,
        "query-input": "required name=search_term_string",
      },
    },
    {
      "@type": "Organization",
      name: SITE_NAME,
      url: SITE_URL,
      description: SITE_TAGLINE,
      sameAs: ["https://github.com/Talyen/amber"],
      address: {
        "@type": "PostalAddress",
        addressCountry: "US",
      },
      contactPoint: {
        "@type": "ContactPoint",
        email: "research@amberstocks.com",
        contactType: "customer support",
        url: `${SITE_URL}/contact`,
      },
    },
  ],
};

export default async function HomePage() {
  const [entries, insiderBuySummaries, materialEventSummaries] = await Promise.all([
    getSearchIndex(),
    getInsiderBuySummaries(),
    getMaterialEventSummaries(),
  ]);
  const exploreEntries = entries.map(toExploreEntry);
  const lensContext = {
    insiderBuySummaries,
    materialEventSummaries,
    insiderBuyTickers: new Set(Object.keys(insiderBuySummaries)),
    materialEventTickers: new Set(Object.keys(materialEventSummaries)),
  };
  const initialLensCounts: Record<string, number> = {};
  for (const lens of DISCOVERY_LENSES) {
    let count = 0;
    for (const entry of exploreEntries) {
      if (lens.filter(entry, lensContext)) count++;
    }
    initialLensCounts[lens.id] = count;
  }
  const sectorCounts = new Map<string, number>();
  for (const entry of exploreEntries) {
    sectorCounts.set(entry.sector, (sectorCounts.get(entry.sector) ?? 0) + 1);
  }
  const initialSectors = [...sectorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([sector]) => sector);
  const featuredSet = new Set<string>(featuredTickers);
  const sortedByCap = [...exploreEntries].sort((a, b) => b.marketCap - a.marketCap);
  const initialEntries = sortedByCap.slice(0, 40);
  const included = new Set(initialEntries.map((entry) => entry.ticker));
  for (const entry of sortedByCap) {
    if (featuredSet.has(entry.ticker) && !included.has(entry.ticker)) {
      initialEntries.push(entry);
      included.add(entry.ticker);
    }
  }

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(homeStructuredDataJsonLd) }}
      />
      <SignalIndex
        footerDisclosure={<><RssFeedBanner /><HomepageAboutDisclosure /></>}
        entries={initialEntries}
        partialCatalog
        prefetchFullCatalog
        initialTotalCount={exploreEntries.length}
        initialSectors={initialSectors}
        initialLensCounts={initialLensCounts}
        insiderBuySummaries={insiderBuySummaries}
        materialEventSummaries={materialEventSummaries}
      />
    </>
  );
}

function HomepageAboutDisclosure() {
  const linkClass = "underline decoration-[var(--border-strong)] underline-offset-2 hover:text-[var(--text-primary)]";
  return (
    <section
      aria-label="About Amber and research hubs"
      className="mt-16 border-t border-[var(--border)] pt-6 text-xs text-[var(--text-secondary)]"
    >
      <div className="max-w-3xl space-y-2 leading-relaxed">
        <h2 className="text-xs font-semibold text-[var(--text-primary)]">
          Fundamental research built from SEC EDGAR filings
        </h2>
        <p>
          Amber is a free stock screener for fundamental research on US-listed companies using official SEC EDGAR financial statements and disclosures. Compare companies on{" "}
          <Link prefetch={false} href="/research/true-free-cash-flow" className={linkClass}>True Free Cash Flow</Link>{" "}
          (operating cash flow minus capital expenditures and stock-based compensation), four-year diluted share changes, and{" "}
          <Link prefetch={false} href="/reverse-dcf-calculator" className={linkClass}>Reverse DCF implied growth</Link>, or put up to five tickers side by side in{" "}
          <Link prefetch={false} href="/compare" className={linkClass}>company comparison</Link>.
        </p>
        <p>
          Banks and insurers switch to{" "}
          <Link prefetch={false} href="/research/bank-valuation-rotce" className={linkClass}>tangible book value and ROTCE</Link>, while REITs switch to{" "}
          <Link prefetch={false} href="/research/reit-ffo-valuation" className={linkClass}>Funds From Operations</Link>. Browse live{" "}
          <Link prefetch={false} href="/rankings" className={linkClass}>fundamental rankings</Link>,{" "}
          <Link prefetch={false} href="/sectors" className={linkClass}>sector benchmarks</Link>,{" "}
          <Link prefetch={false} href="/research/weekly" className={linkClass}>weekly SEC recaps</Link>, the{" "}
          <Link prefetch={false} href="/filings/upcoming" className={linkClass}>upcoming filings calendar</Link>,{" "}
          <Link prefetch={false} href="/feed" className={linkClass}>filing diffs and insider buys</Link>, or query the keyless{" "}
          <Link prefetch={false} href="/docs" className={linkClass}>REST API</Link> and{" "}
          <Link prefetch={false} href="/mcp" className={linkClass}>MCP server</Link>.
        </p>
      </div>
    </section>
  );
}
