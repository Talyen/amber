import type { Metadata } from "next";
import Link from "next/link";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { WidgetBuilder, type WidgetTickerOption } from "@/components/WidgetBuilder";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: { absolute: "Free Embeddable Stock Charts & SEC Widgets | Amber" },
  description:
    "Embed live SEC EDGAR revenue Sankeys, True Free Cash Flow vs. stock-based compensation charts, and Reverse DCF widgets on Substack, blogs, or research sites with zero API key.",
  alternates: { canonical: `${SITE_URL}/widgets` },
  openGraph: {
    title: "Free Embeddable Stock Charts & SEC Widgets",
    description:
      "Copy-paste iframe embeds for live revenue Sankeys, True FCF vs. SBC charts, and Reverse DCF visuals backed by SEC EDGAR filings.",
    url: `${SITE_URL}/widgets`,
  },
};

const widgetJsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    buildBreadcrumbJsonLd([
      { name: "Amber", path: "/" },
      { name: "Embeddable Widgets", path: "/widgets" },
    ]),
    {
      "@type": "WebApplication",
      name: "Amber Embeddable Stock Chart Widgets",
      applicationCategory: "FinanceApplication",
      operatingSystem: "Web",
      url: `${SITE_URL}/widgets`,
      description:
        "Free iframe widgets for embedding SEC-verified revenue Sankey diagrams, True Free Cash Flow charts, and Reverse DCF valuation cards.",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    },
  ],
};

export default async function WidgetsPage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });
  const options: WidgetTickerOption[] = entries
    .filter((e) => !e.scenarioBasis.equityLensOnly && e.marketCap > 0)
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 120)
    .map((e) => ({ ticker: e.ticker, name: e.name }));

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(widgetJsonLd) }}
      />
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <p className="eyebrow text-[var(--amber)]">Embeddable Visuals</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
          Free Embeddable Stock Charts
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--text-secondary)]">
          Drop live, SEC-attributed revenue Sankeys, True Free Cash Flow bridges, and Reverse DCF cards into Substack posts, Notion docs, or blogs. No account or API key required, and every chart updates automatically when a new 10-K or 10-Q is filed.
        </p>

        <WidgetBuilder options={options} />

        <section className="mt-12 grid gap-6 border-t border-[var(--border)] pt-8 text-sm sm:grid-cols-3">
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Always current SEC data</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Charts pull from Amber&apos;s nightly SEC EDGAR XBRL pipeline, so embedded visuals stay updated across quarterly filings without manual screenshot refreshes.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Light and dark ready</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Leave theme on auto to match each reader&apos;s system preference, or pin light or dark mode to fit your publication&apos;s palette.
            </p>
          </div>
          <div>
            <h2 className="font-semibold text-[var(--text-primary)]">Need raw JSON or CSV?</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
              Query the same underlying numbers programmatically through Amber&apos;s keyless{" "}
              <Link prefetch={false} href="/docs" className="text-[var(--amber)] hover:underline">
                public REST API
              </Link>{" "}
              or{" "}
              <Link prefetch={false} href="/mcp" className="text-[var(--amber)] hover:underline">
                MCP server
              </Link>
              .
            </p>
          </div>
        </section>

        <SiteFooter />
      </main>
    </div>
  );
}
