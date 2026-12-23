import type { SearchIndexEntry } from "../data/search-index.ts";

export type CommandSearchSource = Pick<SearchIndexEntry,
  "ticker" | "name" | "sector" | "marketCap" | "trueFcf" | "sbcPctRevenue"> & {
  price?: number;
  scenarioBasis: Pick<SearchIndexEntry["scenarioBasis"], "equityLensOnly">;
};

export function toCommandSearchEntry({
  ticker, name, sector, marketCap, trueFcf, sbcPctRevenue, price, scenarioBasis,
}: CommandSearchSource) {
  return {
    ticker,
    name,
    sector,
    marketCap,
    trueFcf: scenarioBasis.equityLensOnly ? null : trueFcf,
    sbcPctRevenue,
    ...(typeof price === "number" && Number.isFinite(price) && price > 0
      ? { price: Math.round(price * 100) / 100 }
      : {}),
  };
}

export type CommandSearchEntry = ReturnType<typeof toCommandSearchEntry>;

type SearchableCompany = Pick<SearchIndexEntry, "ticker" | "name" | "sector"> & { marketCap?: number };

export function normalizeCompanySearchText(text: string): string {
  return text.trim().toLowerCase().replace(/[‘’]/g, "'");
}

export function createCompanySearch<T extends SearchableCompany>(
  entries: readonly T[],
  { includeSector = true }: { includeSector?: boolean } = {},
) {
  let ordered: T[] | undefined;
  const normalize = (entry: T) => ({
    entry,
    ticker: entry.ticker.toLowerCase(),
    name: normalizeCompanySearchText(entry.name),
    sector: includeSector ? entry.sector.toLowerCase() : "",
  });
  let indexed: ReturnType<typeof normalize>[] | undefined;

  return (query: string, limit: number, excluded?: ReadonlySet<string>): T[] => {
    if (!entries.length || !limit) return [];
    ordered ??= [...entries].sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
    const term = normalizeCompanySearchText(query);
    if (!term) {
      return (excluded?.size ? ordered.filter(entry => !excluded.has(entry.ticker)) : ordered).slice(0, limit);
    }

    indexed ??= ordered.map(normalize);
    const exact: T[] = [];
    const prefixes: T[] = [];
    const other: T[] = [];
    // Each group is already in market-cap order. Later matches cannot displace its leaders.
    const capacity = limit < 0 ? Infinity : Math.trunc(limit);
    for (const { entry, ticker, name, sector } of indexed) {
      if (excluded?.has(entry.ticker)) continue;
      if (ticker === term) {
        exact.push(entry);
        if (exact.length === capacity) break;
      } else if (ticker.startsWith(term)) {
        if (prefixes.length < capacity) prefixes.push(entry);
      } else if (other.length < capacity && (ticker.includes(term) || name.includes(term) || sector.includes(term))) {
        other.push(entry);
      }
    }
    return exact.concat(prefixes, other).slice(0, limit);
  };
}

export function searchCompanies<T extends SearchableCompany>(
  entries: readonly T[],
  query: string,
  limit: number,
  options?: { includeSector?: boolean },
): T[] {
  return createCompanySearch(entries, options)(query, limit);
}
