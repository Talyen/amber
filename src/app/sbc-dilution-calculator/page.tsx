import type { Metadata } from "next";
import Link from "next/link";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { SbcDilutionCalculator, type SbcCalculatorPreset } from "@/components/SbcDilutionCalculator";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: { absolute: "Stock-Based Compensation & Share Dilution Calculator | Amber" },
  description:
    "Calculate SBC-adjusted True Free Cash Flow, multi-year shareholder dilution, and real P/FCF multiples using live SEC EDGAR filings or custom inputs.",
  alternates: { canonical: `${SITE_URL}/sbc-dilution-calculator` },
  openGraph: {
    title: "Stock-Based Compensation & Share Dilution Calculator",
    description:
      "Measure how stock-based compensation reduces headline Free Cash Flow and compounds diluted share count over time.",
    url: `${SITE_URL}/sbc-dilution-calculator`,
  },
};

const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    buildBreadcrumbJsonLd([
      { name: "Amber", path: "/" },
      { name: "SBC & Dilution Calculator", path: "/sbc-dilution-calculator" },
    ]),
    {
      "@type": "WebApplication",
      name: "Amber Stock-Based Compensation & Dilution Calculator",
      applicationCategory: "FinanceApplication",
      operatingSystem: "Web",
      url: `${SITE_URL}/sbc-dilution-calculator`,
      description:
        "Calculate True Free Cash Flow after stock-based compensation, cumulative multi-year share dilution, and SBC-adjusted valuation multiples.",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    },
  ],
};

export default async function SbcDilutionCalculatorPage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });
  const presets: SbcCalculatorPreset[] = entries
    .filter((e) => !e.scenarioBasis.equityLensOnly && e.marketCap > 0 && e.revenue > 0 && e.sbc >= 0)
    .sort((a, b) => b.marketCap - a.marketCap)
    // A preset fills in the dilution rate, so it needs a measured one.
    .flatMap((e) => e.netDilutionCagr === null ? [] : [{
      ticker: e.ticker,
      name: e.name,
      marketCap: e.marketCap,
      revenue: e.revenue,
      reportedFcf: e.reportedFcf,
      sbc: e.sbc,
      netDilutionCagr: e.netDilutionCagr,
    }]);

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <p className="eyebrow text-[var(--amber)]">Cash Flow Quality Tool</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
          Stock-Based Compensation &amp; Dilution Calculator
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-[var(--text-secondary)]">
          Deduct stock-based compensation from headline Free Cash Flow to see True FCF, the real valuation multiple, and how much ownership compounds away or concentrates over your holding period.
        </p>

        <SbcDilutionCalculator presets={presets} />

        <section className="mt-12 grid gap-6 border-t border-[var(--border)] pt-8 text-sm sm:grid-cols-3">
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Why deduct SBC from Free Cash Flow?</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              GAAP operating cash flow adds back stock-based compensation as a non-cash charge. Because equity grants dilute existing owners or require cash buybacks to offset, deducting SBC reveals cash actually available to shareholders.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">How compounding dilution works</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              A 3% annual share count increase reduces an owner&apos;s claim on future earnings by about 14% over 5 years and 26% over 10 years, even if the business grows revenue steadily.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Compare across the market</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              See which public companies carry the heaviest equity comp burden in{" "}
              <Link prefetch={false} href="/rankings/highest-stock-based-compensation" className="text-[var(--amber)] hover:underline">
                Highest SBC %
              </Link>{" "}
              or which companies retire shares fastest in{" "}
              <Link prefetch={false} href="/rankings/biggest-share-buybacks" className="text-[var(--amber)] hover:underline">
                Biggest Share Buybacks
              </Link>
              .
            </p>
          </div>
        </section>

        <div className="mt-8 flex flex-wrap gap-4 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/fcf-yield-calculator" className="text-[var(--amber)] hover:underline">
            True FCF Yield Calculator
          </Link>
          <Link prefetch={false} href="/reverse-dcf-calculator" className="hover:text-[var(--text-primary)]">
            Reverse DCF Calculator
          </Link>
          <Link prefetch={false} href="/rule-of-40-calculator" className="hover:text-[var(--text-primary)]">
            Rule of 40 Calculator
          </Link>
          <Link prefetch={false} href="/research/true-free-cash-flow" className="hover:text-[var(--text-primary)]">
            What is True Free Cash Flow?
          </Link>
        </div>

        <SiteFooter />
      </main>
    </div>
  );
}
