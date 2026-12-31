import type { DiscoveryLens, IndexSortKey } from "./insights.ts";

type SortDirection = "asc" | "desc";
type LensSort = Pick<DiscoveryLens, "id" | "defaultSortKey" | "defaultSortDir">;

const numericFilters = [
  "fcf",
  "sbc",
  "imp",
  "dil",
  "cap",
  "shy",
  "ptbv",
  "rotce",
  "pffo",
  "irr",
] as const;

export type ExploreMarket = "All" | "US" | "Global";

export function exploreMarket(value: string | null | undefined): ExploreMarket {
  return value === "US" || value === "Global" ? value : "All";
}

export function exploreSortDefaults(lens: LensSort | null) {
  return {
    sortKey: lens?.defaultSortKey ?? "marketCap",
    sortDir: lens?.defaultSortDir ?? "desc",
  };
}

export function readExploreLink(
  params: URLSearchParams,
  initialLens: LensSort | null,
  lenses: readonly LensSort[],
  sectors: readonly string[],
  sortableKeys: (lensId: string | null) => readonly IndexSortKey[],
) {
  const lensParam = params.get("lens");
  const lens = lensParam === "all" ? null : lenses.find(({ id }) => id === lensParam) ?? initialLens;
  const { sortKey: defaultKey, sortDir: defaultDir } = exploreSortDefaults(lens);
  const sortKey = sortableKeys(lens?.id ?? null).find((key) => key === params.get("sort"));
  const direction = params.get("dir");
  const sector = sectors.find((value) => value === params.get("sector")) ?? "All";

  return {
    lensId: lens?.id ?? null,
    groupBySector: params.get("group") === "sector",
    sector,
    market: exploreMarket(params.get("market")),
    sortKey: sortKey ?? defaultKey,
    // Older links omitted the direction when it was descending.
    sortDir: direction === "asc" || direction === "desc" ? direction : sortKey ? "desc" : defaultDir,
    fcf: numericFilter(params.get("fcf")),
    sbc: numericFilter(params.get("sbc")),
    imp: numericFilter(params.get("imp")),
    dil: numericFilter(params.get("dil")),
    cap: numericFilter(params.get("cap")),
    shy: numericFilter(params.get("shy")),
    ptbv: numericFilter(params.get("ptbv")),
    rotce: numericFilter(params.get("rotce")),
    pffo: numericFilter(params.get("pffo")),
    irr: numericFilter(params.get("irr")),
  };
}

function numericFilter(raw: string | null) {
  const value = raw?.trim() ?? "";
  return value && Number.isFinite(Number(value)) ? value : "";
}

export function writeExploreLink(
  params: URLSearchParams,
  state: Partial<Record<typeof numericFilters[number], string>> & {
    sector: string;
    market?: ExploreMarket;
    groupBySector?: boolean;
    sortKey: IndexSortKey;
    sortDir: SortDirection;
  },
  lens: LensSort | null,
  initialLens: LensSort | null,
) {
  const set = (key: string, value: string) => {
    if (value) params.set(key, value);
    else params.delete(key);
  };
  set("lens", lens?.id ?? (initialLens ? "all" : ""));
  for (const key of numericFilters) set(key, numericFilter(state[key] ?? null));
  set("group", state.groupBySector ? "sector" : "");
  set("sector", state.sector === "All" ? "" : state.sector);
  set("market", !state.market || state.market === "All" ? "" : state.market);
  const defaults = exploreSortDefaults(lens);
  const customSort = state.sortKey !== defaults.sortKey || state.sortDir !== defaults.sortDir;
  set("sort", customSort ? state.sortKey : "");
  set("dir", customSort ? state.sortDir : "");
}
