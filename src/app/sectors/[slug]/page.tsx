import type { Metadata } from "next";
import { cache } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getFundamentalsIndex, getSectorBenchmark } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { SectorQuadrantChart } from "@/components/SectorQuadrantChart";
import { SectorTable } from "@/components/SectorTable";
import { median, sectorSlug, summarizeSector } from "@/lib/sector-benchmarks";
import { formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd, buildDatasetJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;
export const dynamicParams = true;

export async function generateStaticParams() {
  const entries = await getFundamentalsIndex();
  const slugs = Array.from(new Set(entries.map((e) => sectorSlug(e.sector))));
  return slugs.map((slug) => ({ slug }));
}

const resolveSector = cache(async (slug: string) => {
  const entries = await getFundamentalsIndex();
  const sectorName = entries.find((e) => sectorSlug(e.sector) === slug)?.sector ?? null;
  if (!sectorName) return null;
  const sectorEntries = entries
    .filter((e) => e.sector === sectorName)
    .sort((a, b) => b.marketCap - a.marketCap);
  const benchmark = getSectorBenchmark(sectorName, entries);
  // The public sector API reads the same summary, so agents and this page agree.
  const { medians } = summarizeSector(sectorName, entries);
  const medianDilution = medians.netDilutionCagr;
  const medianImplied = medians.impliedCagr;
  return { sectorName, sectorEntries, benchmark, medianDilution, medianImplied };
});

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const resolved = await resolveSector(slug);
  if (!resolved) return { title: "Sector Not Found" };

  const { sectorName, sectorEntries, benchmark } = resolved;
  const title = `${sectorName} Stocks: True FCF, SBC & Reverse DCF Benchmarks`;
  const description = `Compare ${sectorEntries.length} ${sectorName} companies on SEC-verified True Free Cash Flow (median ${formatPct(benchmark?.medianTrueFcfMargin ?? null)}), Stock-Based Compensation (median ${formatPct(benchmark?.medianSbcPctRevenue ?? null)}), and priced-in 10Y growth.`;
  const canonicalUrl = `${SITE_URL}/sectors/${slug}`;
  return {
    title,
    description,
    alternates: { canonical: canonicalUrl },
    openGraph: { title, description, url: canonicalUrl },
  };
}

export default async function SectorHubPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const resolved = await resolveSector(slug);
  if (!resolved) notFound();

  const { sectorName, sectorEntries, benchmark, medianDilution, medianImplied } = resolved;

  // Sector entries are already ordered by market cap.
  const members = sectorEntries.map((c) => {
    const cash = !c.scenarioBasis.equityLensOnly;
    return {
      ticker: c.ticker, name: c.name, marketCap: c.marketCap,
      trueFcf: cash ? c.trueFcf : null, trueFcfMargin: cash ? c.trueFcfMargin : null,
      sbcPctRevenue: c.sbcPctRevenue, salesGrowth: c.salesGrowth ?? null,
      netDilutionCagr: c.netDilutionCagr, impliedCagr: c.impliedCagr,
    };
  });
  const mapMedians = {
    trueFcfMargin: benchmark?.medianTrueFcfMargin ?? null,
    impliedCagr: medianImplied,
    sbcPctRevenue: benchmark?.medianSbcPctRevenue ?? null,
    salesGrowth: median(members.flatMap((m) => m.salesGrowth !== null ? [m.salesGrowth] : [])),
  };

  const sectorJsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Sectors", path: "/sectors" },
        { name: sectorName, path: `/sectors/${slug}` },
      ]),
      buildDatasetJsonLd({
        name: `${sectorName} Stocks Fundamental Benchmarks (SEC EDGAR)`,
        description: `SEC-verified True Free Cash Flow, stock-based compensation, share dilution, and Reverse DCF implied growth for ${sectorEntries.length} ${sectorName} companies.`,
        url: `/sectors/${slug}`,
        keywords: [sectorName, "True Free Cash Flow", "stock-based compensation", "Reverse DCF"],
        distributions: [
          { encodingFormat: "application/json", contentUrl: `/api/public/sectors/${slug}` },
          { encodingFormat: "text/markdown", contentUrl: `/api/public/sectors/${slug}?format=markdown` },
        ],
      }),
      ...(benchmark
        ? [
            {
              "@type": "FAQPage",
              mainEntity: [
                {
                  "@type": "Question",
                  name: `What is the median True Free Cash Flow margin for ${sectorName} stocks?`,
                  acceptedAnswer: {
                    "@type": "Answer",
                    text: `Across ${sectorEntries.length} ${sectorName} companies tracked on Amber from SEC EDGAR filings, the median True Free Cash Flow margin (FCF minus stock-based compensation) is ${formatPct(benchmark.medianTrueFcfMargin)} and the median stock-based compensation burden is ${formatPct(benchmark.medianSbcPctRevenue)} of revenue.`,
                  },
                },
                ...(medianImplied !== null
                  ? [
                      {
                        "@type": "Question",
                        name: `What 10-year revenue growth is priced into ${sectorName} stocks?`,
                        acceptedAnswer: {
                          "@type": "Answer",
                          text: `The median Reverse DCF implied 10-year revenue growth rate for ${sectorName} stocks on Amber is ${formatPct(medianImplied, true)} per year, with a median 4-year net diluted share change of ${formatPct(medianDilution, true)} per year.`,
                        },
                      },
                    ]
                  : []),
              ],
            },
          ]
        : []),
    ],
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(sectorJsonLd) }}
      />
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-7 sm:px-6">
        <Link
          prefetch={false}
          href="/sectors"
          className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--amber)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          All Sectors
        </Link>

        <section className="mt-3 pb-6">
          <h1 className="text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">
            {sectorName}
          </h1>
          <p className="mt-2 text-sm text-[var(--text-muted)]">{sectorEntries.length} companies</p>

          {benchmark && (
            <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="card p-3.5">
                <div className="text-2xs text-[var(--text-muted)]">Median True FCF %</div>
                <div className="font-mono-num mt-1 text-lg font-semibold text-[var(--amber)]">
                  {formatPct(benchmark.medianTrueFcfMargin)}
                </div>
              </div>
              <div className="card p-3.5">
                <div className="text-2xs text-[var(--text-muted)]">Median Stock Comp %</div>
                <div className="font-mono-num mt-1 text-lg font-semibold text-[var(--sbc)]">
                  {formatPct(benchmark.medianSbcPctRevenue)}
                </div>
              </div>
              <div className="card p-3.5">
                <div className="text-2xs text-[var(--text-muted)]">Median 4Y Share Chg</div>
                <div className="font-mono-num mt-1 text-lg font-semibold text-[var(--text-primary)]">
                  {medianDilution !== null ? `${formatPct(medianDilution, true)}/yr` : "N/A"}
                </div>
              </div>
              <div className="card p-3.5">
                <div className="text-2xs text-[var(--text-muted)]">Median Priced-In 10Y</div>
                <div className="font-mono-num mt-1 text-lg font-semibold text-[var(--text-primary)]">
                  {medianImplied !== null ? `${formatPct(medianImplied)}/yr` : "N/A"}
                </div>
              </div>
            </div>
          )}
        </section>

        <SectorQuadrantChart sector={sectorName} sectorSlug={slug} points={members} medians={mapMedians} />

        <SectorTable sector={sectorName} rows={members} />

        <SiteFooter />
      </main>
    </div>
  );
}
