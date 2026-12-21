import type { Metadata } from "next";
import Link from "next/link";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { FcfYieldCalculator, type FcfYieldPreset } from "@/components/FcfYieldCalculator";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: { absolute: "Free Cash Flow Yield Calculator (SBC-Adjusted True FCF) | Amber" },
  description:
    "Calculate headline Free Cash Flow yield, SBC-adjusted True FCF yield, and Enterprise Value FCF yield for any stock using live SEC EDGAR filings or custom numbers.",
  alternates: { canonical: `${SITE_URL}/fcf-yield-calculator` },
  openGraph: {
    title: "Free Cash Flow Yield Calculator (SBC-Adjusted True FCF)",
    description:
      "Compare headline Free Cash Flow yield against True Free Cash Flow yield after stock-based compensation.",
    url: `${SITE_URL}/fcf-yield-calculator`,
  },
};

const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    buildBreadcrumbJsonLd([
      { name: "Amber", path: "/" },
      { name: "FCF Yield Calculator", path: "/fcf-yield-calculator" },
    ]),
    {
      "@type": "WebApplication",
      name: "Amber Free Cash Flow Yield Calculator",
      applicationCategory: "FinanceApplication",
      operatingSystem: "Web",
      url: `${SITE_URL}/fcf-yield-calculator`,
      description:
        "Calculate headline Free Cash Flow yield, SBC-adjusted True FCF yield, and EV/True FCF multiples.",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    },
  ],
};

export default async function FcfYieldCalculatorPage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });
  const presets: FcfYieldPreset[] = entries
    .filter((e) => !e.scenarioBasis.equityLensOnly && e.marketCap > 0 && e.revenue > 0)
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 120)
    .map((e) => ({
      ticker: e.ticker,
      name: e.name,
      marketCap: e.marketCap,
      revenue: e.revenue,
      reportedFcf: e.reportedFcf,
      sbc: e.sbc,
      trueFcf: e.trueFcf,
    }));

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <p className="eyebrow text-[var(--amber)]">Valuation Tool</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
          Free Cash Flow Yield Calculator
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-[var(--text-secondary)]">
          Measure how much owner cash flow a business produces relative to its Market Cap and Enterprise Value, both before and after deducting stock-based compensation.
        </p>

        <FcfYieldCalculator presets={presets} />

        <section className="mt-12 grid gap-6 border-t border-[var(--border)] pt-8 text-sm sm:grid-cols-3">
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Formula</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              True FCF Yield equals (Operating Cash Flow minus CapEx minus Stock-Based Compensation) divided by Market Cap. Dividing by Enterprise Value accounts for net debt or net cash on the balance sheet.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Comparing against bond yields</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Unlike earnings yield, True FCF yield reflects real capital intensity and equity compensation. Comparing it to Treasury yields shows how much growth you need to justify the multiple.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Live market ranking</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Browse the highest-yielding cash generators across the US market in{" "}
              <Link prefetch={false} href="/rankings/highest-true-fcf-yield" className="text-[var(--amber)] hover:underline">
                Highest True FCF Yield
              </Link>
              .
            </p>
          </div>
        </section>

        <div className="mt-8 flex flex-wrap gap-4 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/sbc-dilution-calculator" className="text-[var(--amber)] hover:underline">
            SBC &amp; Dilution Calculator
          </Link>
          <Link prefetch={false} href="/reverse-dcf-calculator" className="hover:text-[var(--text-primary)]">
            Reverse DCF Calculator
          </Link>
          <Link prefetch={false} href="/rule-of-40-calculator" className="hover:text-[var(--text-primary)]">
            Rule of 40 Calculator
          </Link>
          <Link prefetch={false} href="/rankings" className="hover:text-[var(--text-primary)]">
            All Live Rankings
          </Link>
        </div>

        <SiteFooter />
      </main>
    </div>
  );
}
