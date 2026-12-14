import type { Metadata } from "next";
import Link from "next/link";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { ReverseDcfCalculator, type CalculatorPreset } from "@/components/ReverseDcfCalculator";
import { SITE_URL } from "@/lib/site";

export const revalidate = 86400;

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

export default async function ReverseDcfCalculatorPage() {
  const entries = await getFundamentalsIndex();
  const presets: CalculatorPreset[] = entries
    .filter((e) => !e.scenarioBasis.equityLensOnly && e.marketCap > 0 && e.revenue > 0)
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 120)
    .map((e) => ({
      ticker: e.ticker,
      name: e.name,
      marketCap: e.marketCap,
      revenue: e.revenue,
      trueFcfMargin: e.trueFcfMargin,
      sbcPctRevenue: e.sbcPctRevenue,
    }));

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="index" />
      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <p className="eyebrow text-[var(--amber)]">Valuation Tool</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
          Reverse DCF Calculator
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-[var(--text-secondary)]">
          Instead of guessing a stock&apos;s growth rate, solve for the 10-year revenue CAGR already priced into today&apos;s Enterprise Value—using True Free Cash Flow (FCF minus Stock-Based Compensation).
        </p>

        <ReverseDcfCalculator presets={presets} />

        <div className="mt-8 flex flex-wrap gap-4 text-xs text-[var(--text-muted)]">
          <Link href="/rankings" className="text-[var(--amber)] hover:underline">
            Live Fundamental Rankings
          </Link>
          <Link href="/compare" className="hover:text-[var(--text-primary)]">
            Compare up to 5 companies
          </Link>
          <Link href="/" className="hover:text-[var(--text-primary)]">
            Back to Stock Screener
          </Link>
        </div>

        <SiteFooter />
      </main>
    </div>
  );
}
