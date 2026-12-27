import type { Metadata } from "next";
import Link from "next/link";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { ReverseDcfCalculator, type CalculatorPreset } from "@/components/ReverseDcfCalculator";
import { SITE_URL } from "@/lib/site";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: { absolute: "Free Reverse DCF Calculator (True Free Cash Flow) | Amber" },
  description:
    "Calculate the 10-year revenue growth rate priced into any stock using SEC-verified True Free Cash Flow (FCF minus Stock-Based Compensation) or custom inputs.",
  alternates: { canonical: `${SITE_URL}/reverse-dcf-calculator` },
  openGraph: {
    title: "Free Reverse DCF Calculator (True Free Cash Flow)",
    description:
      "Solve for the 10-year revenue growth rate priced into any public company using SEC True Free Cash Flow.",
    url: `${SITE_URL}/reverse-dcf-calculator`,
  },
};

const calculatorJsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebApplication",
      name: "Amber Reverse DCF Calculator",
      applicationCategory: "FinanceApplication",
      operatingSystem: "Web",
      url: `${SITE_URL}/reverse-dcf-calculator`,
      description:
        "Calculate the 10-year revenue growth rate priced into any public company using SEC-verified True Free Cash Flow (FCF minus Stock-Based Compensation).",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    },
    {
      "@type": "FAQPage",
      mainEntity: [
        {
          "@type": "Question",
          name: "What is a Reverse DCF calculator?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "A Reverse DCF starts from a stock's current Enterprise Value and solves backward for the annual revenue growth rate required over the next 10 years to justify today's price under a chosen cash flow margin, discount rate, and terminal multiple.",
          },
        },
        {
          "@type": "Question",
          name: "Why does Amber use True Free Cash Flow instead of headline Free Cash Flow?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Standard Free Cash Flow adds back stock-based compensation as a non-cash expense. Because equity grants dilute existing shareholders or require real cash buybacks to offset, Amber deducts stock-based compensation from headline Free Cash Flow to measure cash available to owners.",
          },
        },
        {
          "@type": "Question",
          name: "How do I interpret the implied 10-year revenue growth rate?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Compare the implied 10-year revenue CAGR against the company's historical growth, market size, and reinvestment runway. A low implied growth rate suggests modest market expectations; a high implied growth rate requires sustained compounding to earn the chosen hurdle rate.",
          },
        },
      ],
    },
  ],
};

export default async function ReverseDcfCalculatorPage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });
  const presets: CalculatorPreset[] = entries
    .filter((e) => !e.scenarioBasis.equityLensOnly && e.marketCap > 0 && e.marketCap > e.scenarioBasis.netCash && e.revenue > 0)
    .sort((a, b) => b.marketCap - a.marketCap)
    .map((e) => ({
      ticker: e.ticker,
      name: e.name,
      enterpriseValue: e.marketCap - e.scenarioBasis.netCash,
      revenue: e.revenue,
      trueFcfMargin: e.trueFcfMargin,
      sbcPctRevenue: e.sbcPctRevenue,
    }));

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(calculatorJsonLd) }}
      />
      <TopNav activeRoute="index" />
      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <p className="eyebrow text-[var(--amber)]">Valuation Tool</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
          Reverse DCF Calculator
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-[var(--text-secondary)]">
          Instead of guessing a stock&apos;s growth rate, solve for the 10-year revenue CAGR already priced into today&apos;s Enterprise Value using True Free Cash Flow (FCF minus Stock-Based Compensation).
        </p>

        <ReverseDcfCalculator presets={presets} />

        <section className="mt-12 grid gap-6 border-t border-[var(--border)] pt-8 text-sm sm:grid-cols-3">
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">
              How Reverse DCF works
            </h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Traditional DCF models are sensitive to small changes in growth assumptions. A Reverse DCF flips the equation: it takes today&apos;s Enterprise Value as a given and solves for the 10-year revenue growth rate the market is already pricing in.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">
              Why True Free Cash Flow matters
            </h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Headline Free Cash Flow treats stock-based compensation as free. Deducting SBC keeps high-dilution companies from looking artificially cheap and puts cash-heavy businesses on an equal footing.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">
              Reading the implied growth rate
            </h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Test whether the implied 10-year CAGR is realistic against the company&apos;s historical revenue growth and addressable market. You can also browse{" "}
              <Link prefetch={false} href="/rankings/lowest-implied-growth" className="text-[var(--amber)] hover:underline">
                stocks with the lowest implied growth
              </Link>
              .
            </p>
          </div>
        </section>

        <div className="mt-8 flex flex-wrap gap-4 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/rankings" className="text-[var(--amber)] hover:underline">
            Live Fundamental Rankings
          </Link>
          <Link prefetch={false} href="/research" className="hover:text-[var(--text-primary)]">
            Amber Research
          </Link>
          <Link prefetch={false} href="/compare" className="hover:text-[var(--text-primary)]">
            Compare up to 5 companies
          </Link>
          <Link prefetch={false} href="/" className="hover:text-[var(--text-primary)]">
            Back to Stock Screener
          </Link>
        </div>

        <SiteFooter />
      </main>
    </div>
  );
}
