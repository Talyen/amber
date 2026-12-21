import type { Metadata } from "next";
import Link from "next/link";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { RuleOf40Calculator, type RuleOf40Preset } from "@/components/RuleOf40Calculator";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: { absolute: "Rule of 40 Calculator (SBC-Adjusted True FCF) | Amber" },
  description:
    "Calculate a software or growth company's Rule of 40 score on both headline Free Cash Flow and SBC-adjusted True Free Cash Flow using live SEC EDGAR data.",
  alternates: { canonical: `${SITE_URL}/rule-of-40-calculator` },
  openGraph: {
    title: "Rule of 40 Calculator (SBC-Adjusted True FCF)",
    description:
      "Test whether a growth company still clears the Rule of 40 after deducting stock-based compensation.",
    url: `${SITE_URL}/rule-of-40-calculator`,
  },
};

const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    buildBreadcrumbJsonLd([
      { name: "Amber", path: "/" },
      { name: "Rule of 40 Calculator", path: "/rule-of-40-calculator" },
    ]),
    {
      "@type": "WebApplication",
      name: "Amber Rule of 40 Calculator",
      applicationCategory: "FinanceApplication",
      operatingSystem: "Web",
      url: `${SITE_URL}/rule-of-40-calculator`,
      description:
        "Calculate headline and SBC-adjusted True Rule of 40 scores for SaaS and growth stocks using SEC filings.",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    },
  ],
};

export default async function RuleOf40CalculatorPage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });
  const presets: RuleOf40Preset[] = entries
    .filter(
      (e) =>
        !e.scenarioBasis.equityLensOnly &&
        e.marketCap > 0 &&
        e.revenue > 0 &&
        typeof e.revenueCagr === "number" &&
        Number.isFinite(e.revenueCagr)
    )
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 120)
    .map((e) => ({
      ticker: e.ticker,
      name: e.name,
      revenueCagr: e.revenueCagr!,
      trueFcfMargin: e.trueFcfMargin,
      sbcPctRevenue: e.sbcPctRevenue,
    }));

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <p className="eyebrow text-[var(--amber)]">Growth &amp; Profitability Tool</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
          Rule of 40 Calculator (True FCF)
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-[var(--text-secondary)]">
          Add revenue growth and Free Cash Flow margin to score software and growth companies, then strip out stock-based compensation to see which businesses genuinely clear 40%.
        </p>

        <RuleOf40Calculator presets={presets} />

        <section className="mt-12 grid gap-6 border-t border-[var(--border)] pt-8 text-sm sm:grid-cols-3">
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">The standard Rule of 40</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              The Rule of 40 states that a healthy SaaS or high-growth company&apos;s annual revenue growth rate plus its Free Cash Flow margin should equal or exceed 40%.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Where headline FCF misleads</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Many software companies report 25%+ Free Cash Flow margins while issuing 15% to 25% of revenue in stock-based compensation. Deducting SBC separates real cash compounders from serial diluters.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Browse live Rule of 40 leaders</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              See every US company ranked by SBC-adjusted score in{" "}
              <Link prefetch={false} href="/rankings/highest-rule-of-40" className="text-[var(--amber)] hover:underline">
                Highest Rule of 40 Stocks
              </Link>{" "}
              or screen them in the{" "}
              <Link prefetch={false} href="/lenses/rule-of-40" className="text-[var(--amber)] hover:underline">
                Rule of 40 lens
              </Link>
              .
            </p>
          </div>
        </section>

        <div className="mt-8 flex flex-wrap gap-4 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/sbc-dilution-calculator" className="text-[var(--amber)] hover:underline">
            SBC &amp; Dilution Calculator
          </Link>
          <Link prefetch={false} href="/fcf-yield-calculator" className="hover:text-[var(--text-primary)]">
            FCF Yield Calculator
          </Link>
          <Link prefetch={false} href="/reverse-dcf-calculator" className="hover:text-[var(--text-primary)]">
            Reverse DCF Calculator
          </Link>
        </div>

        <SiteFooter />
      </main>
    </div>
  );
}
