import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  getInsiderBuySummaries,
  getMaterialEventSummaries,
  getSearchIndex,
} from "@/data/repository";
import { SignalIndex } from "@/components/SignalIndex";
import { toExploreEntry } from "@/data/search-index";
import { DISCOVERY_LENSES } from "@/lib/insights";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd, buildDatasetJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

export function generateStaticParams() {
  return DISCOVERY_LENSES.map((lens) => ({ slug: lens.id }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const lens = DISCOVERY_LENSES.find((l) => l.id === slug);
  if (!lens) return { title: "Lens Not Found" };

  const title = `${lens.title}: ${lens.subtitle}`;
  const description = `${lens.whyItMatters} Live SEC EDGAR XBRL screen updated nightly on Amber.`;
  const canonicalUrl = `${SITE_URL}/lenses/${lens.id}`;
  return {
    title,
    description,
    alternates: { canonical: canonicalUrl },
    openGraph: { title, description, url: canonicalUrl },
  };
}

export default async function LensPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const lens = DISCOVERY_LENSES.find((l) => l.id === slug);
  if (!lens) notFound();

  const [entries, insiderBuySummaries, materialEventSummaries] =
    await Promise.all([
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
  const matchedEntries = exploreEntries
    .filter((entry) => lens.filter(entry, lensContext))
    .sort((a, b) => lens.sort(a, b, lensContext));
  const sectorCounts = new Map<string, number>();
  for (const entry of exploreEntries) {
    sectorCounts.set(entry.sector, (sectorCounts.get(entry.sector) ?? 0) + 1);
  }
  const initialSectors = [...sectorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([sector]) => sector);
  const initialLensCounts: Record<string, number> = {};
  for (const candidate of DISCOVERY_LENSES) {
    let count = 0;
    for (const entry of exploreEntries) {
      if (candidate.filter(entry, lensContext)) count++;
    }
    initialLensCounts[candidate.id] = count;
  }

  const lensJsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: lens.title, path: `/lenses/${lens.id}` },
      ]),
      buildDatasetJsonLd({
        name: `${lens.title}: ${lens.subtitle}`,
        description: `${lens.whyItMatters} Live SEC EDGAR XBRL screen updated nightly on Amber.`,
        url: `/lenses/${lens.id}`,
        keywords: [lens.title, "SEC EDGAR stock screener", "True Free Cash Flow"],
        distributions: [
          { encodingFormat: "application/json", contentUrl: `/api/public/lenses/${lens.id}` },
          { encodingFormat: "text/markdown", contentUrl: `/api/public/lenses/${lens.id}?format=markdown` },
        ],
      }),
    ],
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(lensJsonLd) }}
      />
      <SignalIndex
        entries={matchedEntries}
        partialCatalog
        initialSectors={initialSectors}
        initialLensId={lens.id}
        initialLensCounts={initialLensCounts}
        lensReport={{
          lensId: lens.id,
          title: lens.title,
          subtitle: lens.subtitle,
          whyItMatters: lens.whyItMatters,
          totalUniverse: entries.length,
          matchTickers: matchedEntries.map((entry) => entry.ticker),
        }}
        insiderBuySummaries={insiderBuySummaries}
        materialEventSummaries={materialEventSummaries}
      />
    </>
  );
}
