"use client";

import Link from "next/link";
import { ShortDate } from "@/components/ShortDate";
import { shortDate } from "@/lib/display-date";
import { Quiet } from "@/components/Quiet";
import dynamic from "next/dynamic";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  SlidersHorizontal,
  Star,
  X,
} from "lucide-react";
import type { ExploreEntry } from "@/data/search-index";
import type {
  InsiderBuySummary,
  MaterialEventSummary,
} from "@/data/repository";
import { useWatchlist } from "@/lib/watchlist";
import { useSavedValuationPresets } from "@/lib/use-saved-valuation-presets";
import { authClient } from "@/lib/auth-client";
import {
  computePresetExpectedReturn,
  computeThesisDrift,
  type PresetValuationEntry,
} from "@/lib/valuation-presets";
import {
  MAX_SAVED_SCREENS,
  readLocalSavedScreens,
  writeLocalSavedScreens,
  type SavedScreen,
} from "@/lib/saved-screens";
import { LensReportHeader } from "@/components/LensReportHeader";
import { TopNav } from "@/components/TopNav";
import { normalizeCompanySearchText } from "@/lib/company-search";
import { CommandSearch } from "@/components/CommandSearch";
import { SiteFooter } from "@/components/SiteFooter";
import { GuestWatchlistBanner } from "@/components/GuestWatchlistBanner";
import { UpsidePill } from "@/components/UpsidePill";

const ExploreScreenerDrawer = dynamic(
  () => import("@/components/ExploreScreenerDrawer").then((m) => m.ExploreScreenerDrawer),
  { ssr: false }
);
import {
  getValuationBusiness, matchesReitPriceToFfo, formatCurrencyCompact, formatPct, formatSharePrice, impliedFiveYearIrrPct } from "@/lib/finance";
import { formatInsiderName, formatInsiderTitle } from "@/lib/insider-format";
import {
  compareInsiderBuyDates,
  compareMaterialEventDates,
  computeRuleOf40Score,
  DISCOVERY_LENSES,
  underpricedUpside,
  type IndexSortKey,
} from "@/lib/insights";

import { featuredTickers } from "@/lib/financial-trends";
import { readExploreLink, writeExploreLink, type ExploreMarket } from "@/lib/explore-link";

type SortKey = IndexSortKey;

interface ScreenerColumn {
  key?: SortKey;
  label: string;
  tip?: string;
  alignLeft?: boolean;
}

const marketCap: ScreenerColumn = { key: "marketCap", label: "Mkt Cap", tip: "Latest market capitalization" };
const trueFcf: ScreenerColumn = {
  key: "trueFcf", label: "True FCF",
  tip: "Free Cash Flow minus Stock-Based Compensation (real cash after equity dilution)",
};
const trueFcfMargin: ScreenerColumn = {
  key: "trueFcfMargin", label: "True FCF %", tip: "True Free Cash Flow as a percentage of Revenue",
};
const stockComp: ScreenerColumn = {
  key: "sbcPctRevenue", label: "Stock Comp %", tip: "Employee stock-based compensation as a % of Revenue",
};
const impliedCagr: ScreenerColumn = {
  key: "impliedCagr", label: "Priced-In Growth",
  tip: "10-year annual revenue growth rate already priced into today's stock price (Reverse DCF)",
};

const defaultColumns: readonly ScreenerColumn[] = [
  marketCap,
  { key: "salesGrowth", label: "Rev growth", tip: "Annualized revenue growth over the last five fiscal years available" },
  { key: "earningsGrowth", label: "EPS growth", tip: "Annualized change in net income per diluted share over up to five fiscal years" },
  trueFcfMargin,
  { key: "roic", label: "ROIC", tip: "Latest fiscal return on invested capital, using a normalized 21% tax rate" },
  stockComp,
  { key: "netDilutionCagr", label: "Share Chg (4Y)", tip: "Annualized change in diluted share count" },
  trueFcf, impliedCagr,
  { key: "impliedFiveYearIrr", label: "Implied 5Y IRR", tip: "Annualized five-year return implied by the valuation close, projected distributions, and five-year target" },
  { key: "fairValueUpsidePct", label: "Upside", tip: "Estimated fair value versus the published closing price" },
];
const initialMetrics = ["salesGrowth", "earningsGrowth", "trueFcfMargin", "roic"];
const columnStorage = "amber-explore-columns-v1";

function entryImpliedIrrPct(c: ExploreEntry): number | null {
  if (c.officialValuation?.status !== "valued") return null;
  return impliedFiveYearIrrPct(c.officialValuation.comparison.upside);
}

function metricLabel(c: ExploreEntry, key: SortKey) {
  switch (key) {
    case "salesGrowth": return formatPct(c.salesGrowth, true);
    case "earningsGrowth": return formatPct(c.earningsGrowth, true);
    case "roic": return formatPct(c.roic);
    case "trueFcfMargin": return formatPct(c.scenarioBasis.equityLensOnly || c.revenue <= 0 ? null : c.trueFcfMargin);
    case "trueFcf": return c.scenarioBasis.equityLensOnly ? "N/A" : formatCurrencyCompact(c.trueFcf);
    case "sbcPctRevenue": return formatPct(c.revenue > 0 ? c.sbcPctRevenue : null);
    case "netDilutionCagr": return formatPct(c.netDilutionCagr, true);
    case "impliedCagr": return formatPct(c.impliedCagr);
    case "impliedFiveYearIrr": return formatPct(entryImpliedIrrPct(c));
  }
}

const lensColumns = new Map<string, readonly ScreenerColumn[]>([
  ["insider-buys", [
    marketCap,
    { key: "insiderBuyValue", label: "Insider Buys", tip: "Total recent open-market Form 4 purchase value" },
    { label: "Latest Buyer", alignLeft: true },
    { key: "insiderBuyDate", label: "Filed", tip: "Most recent Form 4 open-market buy date" },
    { ...trueFcfMargin, tip: "True Free Cash Flow as % of Revenue" },
    impliedCagr,
  ]],
  ["material-events", [
    marketCap, { label: "Form 8-K Event", alignLeft: true }, { label: "Items" },
    { key: "eventDate", label: "Filed", tip: "Most recent high-signal Form 8-K filing date" },
    trueFcf,
  ]],
  ["underpriced", [
    marketCap,
    { label: "Price", tip: "For operating estimates, the price at the valuation close. Other companies show the latest price." },
    { label: "Fair Value", tip: "Estimated value per share. The valuation date appears below the estimate when available." },
    { key: "fairValueUpsidePct", label: "Est. Upside", tip: "Estimated upside or downside using the displayed price and valuation date" },
    trueFcfMargin, impliedCagr,
  ]],
  ["rule-of-40", [
    marketCap,
    { key: "ruleOf40", label: "Rule of 40", tip: "Annualized revenue growth % + True FCF % (after stock-based compensation)" },
    { key: "revenueCagr", label: "Rev Growth", tip: "Annualized multi-year revenue growth rate" },
    trueFcfMargin, stockComp, impliedCagr,
  ]],
]);

function getSortColumns(lensId: string | null) {
  return lensColumns.get(lensId ?? "") ?? defaultColumns;
}

function sortableKeys(lensId: string | null) {
  return getSortColumns(lensId).flatMap(({ key }) => key ? [key] : []);
}

let cachedSavedScreens: { userId: string; screens: SavedScreen[] } | null = null;
let inFlightSavedScreens: { userId: string; promise: Promise<SavedScreen[] | null> } | null = null;

function loadAccountSavedScreens(userId: string): Promise<SavedScreen[] | null> {
  if (cachedSavedScreens?.userId === userId) {
    return Promise.resolve(cachedSavedScreens.screens);
  }
  if (inFlightSavedScreens?.userId === userId) {
    return inFlightSavedScreens.promise;
  }
  const promise = fetch("/api/saved-screens", { signal: AbortSignal.timeout(10_000) })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: { authenticated?: boolean; screens?: SavedScreen[] } | null) => {
      if (!data?.authenticated || !Array.isArray(data.screens)) return null;
      cachedSavedScreens = { userId, screens: data.screens };
      return data.screens;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightSavedScreens?.promise === promise) {
        inFlightSavedScreens = null;
      }
    });
  inFlightSavedScreens = { userId, promise };
  return promise;
}

let cachedPresetEntries: Map<string, PresetValuationEntry> | null = null;
let inFlightPresetEntries: Promise<Map<string, PresetValuationEntry> | null> | null = null;

function loadPresetEntries(): Promise<Map<string, PresetValuationEntry> | null> {
  if (cachedPresetEntries) return Promise.resolve(cachedPresetEntries);
  if (!inFlightPresetEntries) {
    inFlightPresetEntries = fetch("/api/search-index/presets")
      .then((res) => (res.ok ? (res.json() as Promise<PresetValuationEntry[]>) : null))
      .then((rows) => {
        if (!Array.isArray(rows) || rows.length === 0) return null;
        cachedPresetEntries = new Map(rows.map((row) => [row.ticker, row]));
        return cachedPresetEntries;
      })
      .catch(() => null)
      .finally(() => {
        inFlightPresetEntries = null;
      });
  }
  return inFlightPresetEntries;
}

let cachedFullExploreEntries: ExploreEntry[] | null = null;
let inFlightFullExploreEntries: Promise<ExploreEntry[] | null> | null = null;

function loadFullExploreEntries(): Promise<ExploreEntry[] | null> {
  if (cachedFullExploreEntries) return Promise.resolve(cachedFullExploreEntries);
  if (!inFlightFullExploreEntries) {
    inFlightFullExploreEntries = fetch("/api/search-index/explore")
      .then((res) => (res.ok ? (res.json() as Promise<ExploreEntry[]>) : null))
      .then((rows) => {
        if (!Array.isArray(rows) || rows.length === 0) return null;
        cachedFullExploreEntries = rows;
        return cachedFullExploreEntries;
      })
      .catch(() => null)
      .finally(() => {
        inFlightFullExploreEntries = null;
      });
  }
  return inFlightFullExploreEntries;
}

export interface LensReportConfig {
  lensId: string;
  title: string;
  subtitle: string;
  whyItMatters: string;
  totalUniverse: number;
  matchTickers: string[];
}

export function SignalIndex({
  entries: initialEntries,
  partialCatalog = false,
  initialTotalCount = null,
  initialSectors = null,
  initialLensId = null,
  initialLensCounts = null,
  lensHeader = null,
  lensReport = null,
  footerDisclosure = null,
  insiderBuySummaries = {},
  materialEventSummaries = {},
}: {
  entries: ExploreEntry[];
  partialCatalog?: boolean;
  initialTotalCount?: number | null;
  initialSectors?: string[] | null;
  initialLensId?: string | null;
  initialLensCounts?: Record<string, number> | null;
  lensHeader?: React.ReactNode;
  lensReport?: LensReportConfig | null;
  footerDisclosure?: React.ReactNode;
  insiderBuySummaries?: Record<string, InsiderBuySummary>;
  materialEventSummaries?: Record<string, MaterialEventSummary>;
}) {
  const [entries, setEntries] = useState<ExploreEntry[]>(initialEntries);
  const [fullCatalogLoaded, setFullCatalogLoaded] = useState(!partialCatalog);
  const initialLens = initialLensId
    ? DISCOVERY_LENSES.find((l) => l.id === initialLensId) ?? null
    : null;
  const [sortKey, setSortKey] = useState<SortKey>(
    initialLens?.defaultSortKey ?? "marketCap"
  );
  const [sortDir, setSortDir] = useState<"desc" | "asc">(
    initialLens?.defaultSortDir ?? "desc"
  );
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [metrics, setMetrics] = useState(initialMetrics);
  function chooseMetrics(next: string[]) {
    setMetrics(next);
    // A lens can sort by a measure that is not a chosen column, so only react when its column goes away.
    if (metrics.includes(sortKey) && !next.includes(sortKey)) {
      setSortKey("marketCap");
      setSortDir("desc");
    }
    try { localStorage.setItem(columnStorage, JSON.stringify(next)); } catch { /* Session only. */ }
  }
  const [filter, setFilter] = useState("");
  const [selectedSector, setSelectedSector] = useState<string>("All");
  const [selectedMarket, setSelectedMarket] = useState<ExploreMarket>("All");
  const [activeLensId, setActiveLensId] = useState<string | null>(
    initialLens?.id ?? null
  );
  const [watchlistOnly, setWatchlistOnly] = useState(false);
  const [groupBySector, setGroupBySector] = useState(false);
  const [screenerOpen, setScreenerOpen] = useState(false);
  const [minFcfMargin, setMinFcfMargin] = useState("");
  const [maxSbcPct, setMaxSbcPct] = useState("");
  const [maxImplied, setMaxImplied] = useState("");
  const [maxDilution, setMaxDilution] = useState("");
  const [minMarketCapB, setMinMarketCapB] = useState("");
  const [minShareholderYield, setMinShareholderYield] = useState("");
  const [maxPtbv, setMaxPtbv] = useState("");
  const [minRotce, setMinRotce] = useState("");
  const [maxPffo, setMaxPffo] = useState("");
  const [minThesisIrr, setMinThesisIrr] = useState("");
  const [savedScreens, setSavedScreens] = useState<SavedScreen[]>([]);
  const [visibleLimit, setVisibleLimit] = useState(30);
  const heroSearchRef = useRef<HTMLDivElement>(null);
  const hasLensHeader = lensHeader !== null || lensReport !== null;
  const [heroSearchVisible, setHeroSearchVisible] = useState(!hasLensHeader);
  const lensReportMatches = useMemo(() => {
    if (!lensReport) return [];
    const byTicker = new Map(entries.map((entry) => [entry.ticker, entry]));
    return lensReport.matchTickers
      .map((ticker) => byTicker.get(ticker))
      .filter((entry): entry is ExploreEntry => Boolean(entry));
  }, [entries, lensReport]);
  const watchlist = useWatchlist();
  const { data: session } = authClient.useSession();
  const sessionUserId = session?.user?.id ?? null;
  const savedTheses = useSavedValuationPresets(sessionUserId);
  const hasSavedTheses = Object.keys(savedTheses).length > 0;
  const [presetEntriesByTicker, setPresetEntriesByTicker] = useState<Map<string, PresetValuationEntry>>(
    () => cachedPresetEntries ?? new Map()
  );

  useEffect(() => {
    if (!hasSavedTheses || presetEntriesByTicker.size > 0) return;
    let active = true;
    loadPresetEntries().then((loaded) => {
      if (active && loaded) setPresetEntriesByTicker(loaded);
    });
    return () => {
      active = false;
    };
  }, [hasSavedTheses, presetEntriesByTicker.size]);

  const screenLibrary = useRef<{
    userId: string | null;
    screens: SavedScreen[];
    controller: AbortController;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const local = readLocalSavedScreens(sessionUserId);
    const library = { userId: sessionUserId, screens: local, controller };
    screenLibrary.current = library;
    queueMicrotask(() => {
      if (!controller.signal.aborted) setSavedScreens(library.screens);
    });
    if (!sessionUserId) {
      cachedSavedScreens = null;
      inFlightSavedScreens = null;
    } else if (cachedSavedScreens?.userId === sessionUserId) {
      library.screens = cachedSavedScreens.screens;
      queueMicrotask(() => {
        if (!controller.signal.aborted) setSavedScreens(library.screens);
      });
    } else {
      loadAccountSavedScreens(sessionUserId).then((remoteScreens) => {
        if (controller.signal.aborted || !remoteScreens) return;
        // Keep successful edits made while the initial request was in flight.
        const added = library.screens.filter(s => !local.some(old => old.id === s.id));
        const removed = local.filter(old => !library.screens.some(s => s.id === old.id));
        const edited = new Set([...added, ...removed].map(s => s.id));
        library.screens = [...added, ...remoteScreens.filter(s => !edited.has(s.id))];
        cachedSavedScreens = { userId: sessionUserId, screens: library.screens };
        setSavedScreens(library.screens);
        writeLocalSavedScreens(library.screens, sessionUserId);
      });
    }
    return () => controller.abort();
  }, [sessionUserId]);

  function updateScreenLibrary(screens: SavedScreen[]) {
    const library = screenLibrary.current;
    if (!library || library.controller.signal.aborted || library.userId !== sessionUserId) return;
    library.screens = screens;
    if (sessionUserId) {
      cachedSavedScreens = { userId: sessionUserId, screens };
    }
    setSavedScreens(screens);
    writeLocalSavedScreens(screens, sessionUserId);
  }

  const sectors = useMemo(() => {
    if (initialSectors && initialSectors.length > 0) {
      return ["All", ...initialSectors];
    }
    const counts = new Map<string, number>();
    for (const c of entries) {
      counts.set(c.sector, (counts.get(c.sector) ?? 0) + 1);
    }
    return [
      "All",
      ...[...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([sector]) => sector),
    ];
  }, [entries, initialSectors]);

  const [hydratedLens, setHydratedLens] = useState<string | null>();
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const saved = JSON.parse(localStorage.getItem(columnStorage) ?? "null");
        if (Array.isArray(saved)) setMetrics(saved.filter(key => typeof key === "string"));
      } catch { /* Local preferences are optional. */ }
      const state = readExploreLink(
        new URLSearchParams(window.location.search),
        initialLens,
        DISCOVERY_LENSES,
        sectors,
        sortableKeys,
      );
      setActiveLensId(state.lensId);
      setSelectedSector(state.sector);
      setSelectedMarket(state.market);
      setGroupBySector(state.groupBySector);
      setSortKey(state.sortKey);
      setSortDir(state.sortDir);
      setMinFcfMargin(state.fcf);
      setMaxSbcPct(state.sbc);
      setMaxImplied(state.imp);
      setMaxDilution(state.dil);
      setMinMarketCapB(state.cap);
      setMinShareholderYield(state.shy);
      setMaxPtbv(state.ptbv);
      setMinRotce(state.rotce);
      setMaxPffo(state.pffo);
      setMinThesisIrr(state.irr);
      setScreenerOpen(
        Boolean(
          state.fcf ||
            state.sbc ||
            state.imp ||
            state.dil ||
            state.cap ||
            state.shy ||
            state.ptbv ||
            state.rotce ||
            state.pffo ||
            state.irr ||
            state.groupBySector ||
            state.sector !== "All" ||
            state.market !== "All"
        )
      );
      setHydratedLens(initialLens?.id ?? null);
    });
    return () => {
      active = false;
    };
  }, [initialLens, sectors]);

  const activeFilterCount =
    (minFcfMargin.trim() ? 1 : 0) +
    (maxSbcPct.trim() ? 1 : 0) +
    (maxImplied.trim() ? 1 : 0) +
    (maxDilution.trim() ? 1 : 0) +
    (minMarketCapB.trim() ? 1 : 0) +
    (minShareholderYield.trim() ? 1 : 0) +
    (maxPtbv.trim() ? 1 : 0) +
    (minRotce.trim() ? 1 : 0) +
    (maxPffo.trim() ? 1 : 0) +
    (minThesisIrr.trim() ? 1 : 0) +
    (selectedSector !== "All" ? 1 : 0) +
    (selectedMarket !== "All" ? 1 : 0) +
    (groupBySector ? 1 : 0);

  const hasCustomScreen = activeFilterCount > 0;

  const activeLens = DISCOVERY_LENSES.find((l) => l.id === activeLensId) ?? null;

  useEffect(() => {
    if (hydratedLens !== (initialLens?.id ?? null)) return;
    const url = new URL(window.location.href);
    writeExploreLink(url.searchParams, {
      sector: selectedSector,
      market: selectedMarket,
      groupBySector,
      sortKey,
      sortDir,
      fcf: minFcfMargin,
      sbc: maxSbcPct,
      imp: maxImplied,
      dil: maxDilution,
      cap: minMarketCapB,
      shy: minShareholderYield,
      ptbv: maxPtbv,
      rotce: minRotce,
      pffo: maxPffo,
      irr: minThesisIrr,
    }, activeLens, initialLens);
    if (url.href !== window.location.href) {
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
  }, [
    activeLens,
    initialLens,
    hydratedLens,
    groupBySector,
    minFcfMargin,
    maxSbcPct,
    maxImplied,
    maxDilution,
    minMarketCapB,
    minShareholderYield,
    maxPtbv,
    minRotce,
    maxPffo,
    minThesisIrr,
    selectedSector,
    selectedMarket,
    sortKey,
    sortDir,
  ]);

  const lensCtx = useMemo(
    () => ({
      insiderBuySummaries,
      materialEventSummaries,
      insiderBuyTickers: new Set(Object.keys(insiderBuySummaries)),
      materialEventTickers: new Set(Object.keys(materialEventSummaries)),
    }),
    [insiderBuySummaries, materialEventSummaries]
  );

  const [catalogFailed, setCatalogFailed] = useState(false);
  const initialView =
    activeLensId === (initialLens?.id ?? null) &&
    !filter.trim() && !watchlistOnly && !hasCustomScreen &&
    sortKey === (initialLens?.defaultSortKey ?? "marketCap") &&
    sortDir === (initialLens?.defaultSortDir ?? "desc");
  // Lens pages already include every match. Home includes the first page plus featured companies.
  const needsFullCatalog = partialCatalog && !fullCatalogLoaded &&
    (!initialView || (initialTotalCount !== null && visibleLimit > 30));

  useEffect(() => {
    if (!needsFullCatalog || catalogFailed) return;
    let active = true;
    loadFullExploreEntries().then((loaded) => {
      if (!active) return;
      if (!loaded) {
        setCatalogFailed(true);
        return;
      }
      setEntries(loaded);
      setFullCatalogLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [needsFullCatalog, catalogFailed]);

  const lensCounts = useMemo(() => {
    if (!fullCatalogLoaded && initialLensCounts) {
      const map = new Map<string, number>();
      for (const lens of DISCOVERY_LENSES) {
        map.set(lens.id, initialLensCounts[lens.id] ?? 0);
      }
      return map;
    }
    const map = new Map<string, number>();
    for (const lens of DISCOVERY_LENSES) {
      let count = 0;
      for (const entry of entries) {
        if (lens.filter(entry, lensCtx)) count++;
      }
      map.set(lens.id, count);
    }
    return map;
  }, [entries, lensCtx, fullCatalogLoaded, initialLensCounts]);

  function selectLens(lensId: string | null) {
    if (!lensId || lensId === activeLensId) {
      setActiveLensId(null);
      setSortKey("marketCap");
      setSortDir("desc");
    } else {
      const found = DISCOVERY_LENSES.find((l) => l.id === lensId);
      setActiveLensId(lensId);
      if (found) {
        setSortKey(found.defaultSortKey);
        setSortDir(found.defaultSortDir);
      }
    }
    setVisibleLimit(30);
  }

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir((prev) => (prev === "desc" ? "asc" : "desc"));
    } else {
      setSortKey(key);
      setSortDir("desc");
    }
  }

  // Guardrails: exclude extreme XBRL anomalies & banks from FCF margin leaderboards
  const filtered = useMemo(() => {
    const q = normalizeCompanySearchText(filter);
    const minFcfVal = minFcfMargin.trim() !== "" ? Number(minFcfMargin) : null;
    const maxSbcVal = maxSbcPct.trim() !== "" ? Number(maxSbcPct) : null;
    const maxImpVal = maxImplied.trim() !== "" ? Number(maxImplied) : null;
    const maxDilVal = maxDilution.trim() !== "" ? Number(maxDilution) : null;
    const minCapVal = minMarketCapB.trim() !== "" ? Number(minMarketCapB) * 1000 : null;
    const minShyVal = minShareholderYield.trim() !== "" ? Number(minShareholderYield) : null;
    const maxPtbvVal = maxPtbv.trim() !== "" ? Number(maxPtbv) : null;
    const minRotceVal = minRotce.trim() !== "" ? Number(minRotce) : null;
    const maxPffoVal = maxPffo.trim() !== "" ? Number(maxPffo) : null;
    const minIrrVal = minThesisIrr.trim() !== "" ? Number(minThesisIrr) : null;

    return entries.filter((c) => {
      if (watchlistOnly && !watchlist.has(c.ticker)) return false;
      if (activeLens && !activeLens.filter(c, lensCtx)) return false;
      if (selectedSector !== "All" && c.sector !== selectedSector) return false;
      if (selectedMarket !== "All") {
        const isGlobal = "global" in c && c.global === true;
        if (selectedMarket === "US" && isGlobal) return false;
        if (selectedMarket === "Global" && !isGlobal) return false;
      }
      if (minFcfVal !== null && Number.isFinite(minFcfVal) && (c.scenarioBasis.equityLensOnly || c.trueFcfMargin < minFcfVal)) return false;
      if (maxSbcVal !== null && Number.isFinite(maxSbcVal) && c.sbcPctRevenue > maxSbcVal) return false;
      if (maxImpVal !== null && Number.isFinite(maxImpVal) && (c.impliedCagr === null || c.impliedCagr > maxImpVal)) return false;
      if (maxDilVal !== null && Number.isFinite(maxDilVal) && (c.netDilutionCagr === null || c.netDilutionCagr > maxDilVal)) return false;
      if (minCapVal !== null && Number.isFinite(minCapVal) && c.marketCap < minCapVal) return false;
      if (
        minShyVal !== null &&
        Number.isFinite(minShyVal) &&
        (typeof c.shareholderYieldPct !== "number" || c.shareholderYieldPct < minShyVal)
      ) {
        return false;
      }
      if (
        maxPtbvVal !== null &&
        Number.isFinite(maxPtbvVal) &&
        (getValuationBusiness(c) !== "financial" || typeof c.priceToTbv !== "number" || c.priceToTbv > maxPtbvVal)
      ) {
        return false;
      }
      if (
        minRotceVal !== null &&
        Number.isFinite(minRotceVal) &&
        (getValuationBusiness(c) !== "financial" || typeof c.rotcePct !== "number" || c.rotcePct < minRotceVal)
      ) {
        return false;
      }
      if (
        maxPffoVal !== null &&
        Number.isFinite(maxPffoVal) &&
        !matchesReitPriceToFfo(c, maxPffoVal)
      ) {
        return false;
      }
      if (q && !c.ticker.toLowerCase().includes(q) &&
          !normalizeCompanySearchText(c.name).includes(q) && !c.sector.toLowerCase().includes(q)) return false;
      if (minIrrVal !== null && Number.isFinite(minIrrVal)) {
        const preset = savedTheses[c.ticker];
        if (!preset) return false;
        const presetEntry = presetEntriesByTicker.get(c.ticker);
        const proj = presetEntry ? computePresetExpectedReturn(preset, presetEntry) : null;
        if (!proj || proj.irrPct < minIrrVal) return false;
      }
      return true;
    });
  }, [
    entries,
    filter,
    selectedSector,
    selectedMarket,
    activeLens,
    watchlistOnly,
    watchlist,
    lensCtx,
    minFcfMargin,
    maxSbcPct,
    maxImplied,
    maxDilution,
    minMarketCapB,
    minShareholderYield,
    maxPtbv,
    minRotce,
    maxPffo,
    minThesisIrr,
    savedTheses,
    presetEntriesByTicker,
  ]);

  const rows = useMemo(() => {
    return [...filtered].sort((a, b) => {
      let diff = 0;
      if (sortKey === "insiderBuyValue") {
        diff =
          (insiderBuySummaries[a.ticker]?.totalBuyValue ?? 0) -
          (insiderBuySummaries[b.ticker]?.totalBuyValue ?? 0);
      } else if (sortKey === "insiderBuyDate") {
        diff = -compareInsiderBuyDates(a, b, lensCtx);
      } else if (sortKey === "eventDate") {
        diff = -compareMaterialEventDates(a, b, lensCtx);
      } else if (sortKey === "netDilutionCagr" || sortKey === "salesGrowth" || sortKey === "earningsGrowth" || sortKey === "roic" || sortKey === "sbcPctRevenue" || sortKey === "fairValueUpsidePct" || sortKey === "impliedFiveYearIrr" || sortKey === "impliedCagr" || sortKey === "trueFcfMargin" || sortKey === "trueFcf") {
        const metric = (row: ExploreEntry) => {
          if ((sortKey === "trueFcfMargin" || sortKey === "trueFcf") && row.scenarioBasis.equityLensOnly) return null;
          if ((sortKey === "trueFcfMargin" || sortKey === "sbcPctRevenue") && row.revenue <= 0) return null;
          if (sortKey === "fairValueUpsidePct") return underpricedUpside(row) ?? null;
          if (sortKey === "impliedFiveYearIrr") return entryImpliedIrrPct(row);
          return row[sortKey];
        };
        const first = metric(a);
        const second = metric(b);
        if (first == null || second == null) return Number(first == null) - Number(second == null);
        diff = first - second;
      } else if (sortKey === "revenueCagr") {
        diff = (a.revenueCagr ?? -999) - (b.revenueCagr ?? -999);
      } else if (sortKey === "ruleOf40") {
        diff = computeRuleOf40Score(a) - computeRuleOf40Score(b);
      } else {
        diff = a[sortKey] - b[sortKey];
      }
      return sortDir === "desc" ? -diff : diff;
    });
  }, [filtered, sortKey, sortDir, insiderBuySummaries, lensCtx]);

  const resultCount = !fullCatalogLoaded && initialView && initialTotalCount !== null
    ? initialTotalCount
    : rows.length;
  const visibleRows = useMemo(() => rows.slice(0, needsFullCatalog ? 30 : visibleLimit), [rows, needsFullCatalog, visibleLimit]);

  const groupedBySector = useMemo(() => {
    if (!groupBySector) return [];
    const map = new Map<string, ExploreEntry[]>();
    // Cap per-sector DOM rows when viewing the full universe so toggling Group by Sector stays instant
    for (const c of visibleRows) {
      const list = map.get(c.sector) ?? [];
      list.push(c);
      map.set(c.sector, list);
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [groupBySector, visibleRows]);

  useEffect(() => {
    const el = heroSearchRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setHeroSearchVisible(entry.isIntersecting);
      },
      { threshold: 0, rootMargin: "-56px 0px 0px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isInsiderLens = activeLensId === "insider-buys";
  const isEventLens = activeLensId === "material-events";
  const isUnderpricedLens = activeLensId === "underpriced";
  const isRuleOf40Lens = activeLensId === "rule-of-40";
  const isDefaultLens = !isInsiderLens && !isEventLens && !isUnderpricedLens && !isRuleOf40Lens;

  const availableColumns = getSortColumns(activeLensId);
  const custom = availableColumns === defaultColumns;
  const optional = defaultColumns.slice(1, -1);
  const sortColumns = custom ? availableColumns.filter(({ key }) =>
    key && (key === "marketCap" || key === "fairValueUpsidePct" || key === sortKey || metrics.includes(key))
  ) : availableColumns;

  const emptyWatchlist = watchlistOnly && watchlist.tickers.length === 0;
  const colCount = sortColumns.length + 1;

  function renderRow(c: ExploreEntry) {
    const starred = watchlist.has(c.ticker);
    const href = isInsiderLens
      ? `/t/${c.ticker}?tab=insiders`
      : isEventLens
        ? `/t/${c.ticker}/filings`
        : isUnderpricedLens
          ? `/t/${c.ticker}/valuation`
          : `/t/${c.ticker}`;
    const buyInfo = insiderBuySummaries[c.ticker];
    const eventInfo = materialEventSummaries[c.ticker];

    return (
      <tr key={c.ticker} className="cv-row group/row">
        <th scope="row">
          <div className="inline-flex items-center gap-2">
            <button
              type="button"
              disabled={!watchlist.canEdit}
              onClick={() => watchlist.toggle(c.ticker)}
              title={
                starred
                  ? `Remove ${c.ticker} from watchlist`
                  : `Add ${c.ticker} to watchlist`
              }
              aria-label={
                starred
                  ? `Remove ${c.ticker} from watchlist`
                  : `Add ${c.ticker} to watchlist`
              }
              className="watch-star"
              data-starred={starred || undefined}
            >
              <Star
                className="h-3.5 w-3.5"
                fill={starred ? "currentColor" : "none"}
              />
            </button>
            <Link
              href={href}
              prefetch={false}
              rel={isInsiderLens ? "nofollow" : undefined}
              className="group inline-flex min-w-0 items-baseline gap-2.5 @max-[642px]/explore:flex-col @max-[642px]/explore:gap-0"
            >
              <span className="font-ticker w-14 font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                {c.ticker}
              </span>
              <span className="explore-name">
                {c.name}
              </span>
            </Link>
            {watchlistOnly && savedTheses[c.ticker] && (() => {
              const preset = savedTheses[c.ticker];
              const presetEntry = presetEntriesByTicker.get(c.ticker);
              const drift = presetEntry ? computeThesisDrift(preset, presetEntry) : null;
              const badgeClass =
                drift?.status === "trailing"
                  ? "border-[var(--negative)]/40 bg-[var(--negative)]/10 text-[var(--negative)]"
                  : drift?.status === "ahead"
                    ? "border-[var(--positive)]/40 bg-[var(--positive)]/10 text-[var(--positive)]"
                    : "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]";
              const label =
                drift?.status === "trailing"
                  ? "Trailing thesis"
                  : drift?.status === "ahead"
                    ? "Thesis ahead"
                    : "Thesis";
              const tooltipParts = [
                drift?.summary,
                preset.thesisNote ?? `Saved ${preset.lens.toUpperCase()} thesis`,
              ].filter(Boolean);
              return (
                <Link
                  href={`/t/${c.ticker}?tab=dcf&model=scenario`}
                  prefetch={false}
                  rel="nofollow"
                  title={tooltipParts.join(" - ")}
                  className={`rounded-lg border px-1.5 py-0.5 text-2xs font-semibold hover:opacity-90 ${badgeClass}`}
                >
                  {label}
                </Link>
              );
            })()}
          </div>
        </th>
        <td data-label="Mkt Cap" data-sorted={sortKey === "marketCap"} className="font-mono-num">
          {formatCurrencyCompact(c.marketCap)}
        </td>

        {isInsiderLens ? (
          <>
            <td
              data-label="Insider Buys" data-sorted={sortKey === "insiderBuyValue"}
              className="font-mono-num font-semibold text-[var(--positive)]"
            >
              {buyInfo ? formatCurrencyCompact(buyInfo.totalBuyValue) : "N/A"}
              {buyInfo && buyInfo.buyCount > 1 && (
                <span className="ml-1 text-2xs font-normal text-[var(--text-muted)]">
                  ({buyInfo.buyCount})
                </span>
              )}
            </td>
            <td data-label="Latest Buyer" className="!text-left">
              <div className="max-w-[200px] truncate text-xs text-[var(--text-primary)]">
                {buyInfo?.latestBuyer ? formatInsiderName(buyInfo.latestBuyer) : "N/A"}
              </div>
              {buyInfo?.latestTitle && (
                <div className="max-w-[200px] truncate text-2xs text-[var(--text-muted)]">
                  {formatInsiderTitle(buyInfo.latestTitle)}
                </div>
              )}
            </td>
            <td data-label="Filed" data-sorted={sortKey === "insiderBuyDate"} className="font-mono-num text-[var(--text-secondary)]">
              {buyInfo?.latestDate ?? "N/A"}
            </td>
            <td data-label="True FCF %" data-sorted={sortKey === "trueFcfMargin"} className="font-mono-num">
              <Quiet>{formatPct(c.scenarioBasis.equityLensOnly ? null : c.trueFcfMargin)}</Quiet>
            </td>
            <td data-label="Priced-In Growth" data-sorted={sortKey === "impliedCagr"} className="font-mono-num font-medium">
              <Quiet>{formatPct(c.impliedCagr)}</Quiet>
            </td>
          </>
        ) : isEventLens ? (
          <>
            <td data-label="Form 8-K Event" className="!text-left">
              <Link
                href={href}
                prefetch={false}
                className="block max-w-[240px] truncate text-xs font-medium text-[var(--text-primary)] hover:text-[var(--amber)]"
              >
                {eventInfo?.headline ?? "N/A"}
              </Link>
              {eventInfo && eventInfo.eventCount > 1 && (
                <span className="text-2xs text-[var(--text-muted)]">
                  +{eventInfo.eventCount - 1} more recent 8-K
                </span>
              )}
            </td>
            <td data-label="Items" className="font-mono-num text-xs text-[var(--amber)]">
              {eventInfo?.section ?? "N/A"}
            </td>
            <td data-label="Filed" data-sorted={sortKey === "eventDate"} className="font-mono-num text-[var(--text-secondary)]">
              {eventInfo?.filingDate ?? "N/A"}
            </td>
            <td
              data-label="True FCF" data-sorted={sortKey === "trueFcf"}
              className={`font-mono-num font-semibold ${
                c.trueFcf >= 0
                  ? "text-[var(--amber)]"
                  : "text-[var(--negative)]"
              }`}
            >
              {c.scenarioBasis.equityLensOnly ? "N/A" : formatCurrencyCompact(c.trueFcf)}
            </td>
          </>
        ) : isUnderpricedLens ? (
          <>
            <td data-label="Price" className="font-mono-num text-[var(--text-secondary)]">
              {c.officialValuation?.status === "valued"
                ? formatSharePrice(c.officialValuation.comparison.price)
                : typeof c.price === "number" ? formatSharePrice(c.price) : "N/A"}
              {c.officialValuation?.status === "valued" && (
                <span className="block text-xs font-normal text-[var(--text-secondary)]">
                  Close <ShortDate iso={c.officialValuation.comparison.date} />
                </span>
              )}
            </td>
            <td data-label="Fair Value" title={c.officialValuation?.status === "valued" ? "Estimated value at the displayed close" : c.fairValueIssue} className="font-mono-num font-medium text-[var(--text-primary)]">
              {typeof c.fairValue === "number" ? formatSharePrice(c.fairValue) : "N/A"}
              {c.officialValuation?.status === "valued" && (
                <span className="block text-xs font-normal text-[var(--text-secondary)]">
                  <ShortDate iso={c.officialValuation.valuationDate} />
                </span>
              )}
            </td>
            <td
              data-label="Est. upside" data-sorted={sortKey === "fairValueUpsidePct"}
              className={`font-mono-num font-semibold ${
                (underpricedUpside(c) ?? 0) >= 0
                  ? "text-[var(--positive)]"
                  : "text-[var(--negative)]"
              }`}
            >
              {typeof underpricedUpside(c) === "number"
                ? formatPct(underpricedUpside(c)!, true)
                : "N/A"}
              {entryImpliedIrrPct(c) !== null && (
                <span className="block text-xs font-normal text-[var(--text-secondary)]">
                  {formatPct(entryImpliedIrrPct(c))}/yr IRR
                </span>
              )}
            </td>
            <td data-label="True FCF %" data-sorted={sortKey === "trueFcfMargin"} className="font-mono-num">
              <Quiet>{formatPct(c.scenarioBasis.equityLensOnly ? null : c.trueFcfMargin)}</Quiet>
            </td>
            <td data-label="Priced-In Growth" data-sorted={sortKey === "impliedCagr"} className="font-mono-num font-medium">
              <Quiet>{formatPct(c.impliedCagr)}</Quiet>
            </td>
          </>
        ) : isRuleOf40Lens ? (
          <>
            <td
              data-label="Rule of 40" data-sorted={sortKey === "ruleOf40"}
              className="font-mono-num font-semibold text-[var(--amber)]"
            >
              {computeRuleOf40Score(c).toFixed(1)}
            </td>
            <td
              data-label="Rev Growth" data-sorted={sortKey === "revenueCagr"}
              className="font-mono-num text-[var(--positive)]"
            >
              {typeof c.revenueCagr === "number"
                ? formatPct(c.revenueCagr, true)
                : "N/A"}
            </td>
            <td data-label="True FCF %" data-sorted={sortKey === "trueFcfMargin"} className="font-mono-num">
              <Quiet>{formatPct(c.scenarioBasis.equityLensOnly ? null : c.trueFcfMargin)}</Quiet>
            </td>
            <td
              data-label="Stock Comp %" data-sorted={sortKey === "sbcPctRevenue"}
              className="font-mono-num text-[var(--sbc)]"
            >
              <Quiet>{formatPct(c.sbcPctRevenue)}</Quiet>
            </td>
            <td
              data-label="Priced-In Growth" data-sorted={sortKey === "impliedCagr"}
              className="font-mono-num font-medium"
            >
              <Quiet>{formatPct(c.impliedCagr)}</Quiet>
            </td>
          </>
        ) : (
          <>
            {sortColumns.slice(1, -1).map(({ key, label }) => key && (
              <td key={key} data-label={label} data-sorted={sortKey === key} className="font-mono-num">
                <Quiet>{metricLabel(c, key)}</Quiet>
              </td>
            ))}
            <td
              data-gap
              data-label="Upside" data-sorted={sortKey === "fairValueUpsidePct"}
              title={c.officialValuation?.status === "valued"
                ? `${formatSharePrice(c.officialValuation.fairValue)} per share vs. ${formatSharePrice(c.officialValuation.comparison.price)} close on ${c.officialValuation.valuationDate}`
                : c.officialValuation?.reason}
              className="font-mono-num"
            >
              <UpsidePill pct={underpricedUpside(c)} />
            </td>
          </>
        )}
      </tr>
    );
  }


  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav hideNavSearch={heroSearchVisible} />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-5 sm:px-6">
        {!hasLensHeader && (
          <section className="pb-1 pt-2 sm:pt-4">
            <div className="grid items-center gap-3 lg:grid-cols-12">
              <div className="lg:col-span-7">
                <h1 className="text-2xl font-semibold tracking-[-0.035em] text-balance sm:text-4xl">
                  Understand any public company in 60 seconds.
                </h1>
              </div>
              <div ref={heroSearchRef} className="lg:col-span-5">
                <CommandSearch variant="hero" totalCount={initialTotalCount} shortcutEnabled={heroSearchVisible} initialEntries={fullCatalogLoaded ? entries : undefined} />
              </div>
            </div>
            <FeaturedCompanies entries={entries} />
          </section>
        )}

        {/* Living Lens Report Header (on /lenses/[slug]) */}
        {lensHeader ?? (lensReport ? (
          <LensReportHeader
            key={lensReport.lensId}
            lensId={lensReport.lensId}
            title={lensReport.title}
            subtitle={lensReport.subtitle}
            whyItMatters={lensReport.whyItMatters}
            totalUniverse={lensReport.totalUniverse}
            matches={lensReportMatches}
          />
        ) : null)}

        {/* Companies Table + Integrated Lens Filters */}
        <section className="mt-5 @container/explore">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <h2
                id="coverage-caption"
                className="flex items-baseline gap-2 text-sm font-semibold text-[var(--text-primary)]"
              >
                <span>Companies</span>
                <span className="font-mono-num text-xs font-normal text-[var(--text-muted)]">
                  {needsFullCatalog && !initialView ? null : resultCount}
                </span>
              </h2>

              <button
                type="button"
                onClick={() => {
                  setWatchlistOnly((prev) => !prev);
                  setVisibleLimit(30);
                }}
                aria-pressed={watchlistOnly}
                className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                  watchlistOnly
                    ? "bg-[var(--text-primary)] text-[var(--bg)]"
                    : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Star
                  className="h-3.5 w-3.5"
                  fill={watchlistOnly ? "currentColor" : "none"}
                />
                Watchlist
                {watchlist.tickers.length > 0 && (
                  <span className="font-mono-num opacity-75">
                    ({watchlist.tickers.length})
                  </span>
                )}
              </button>
            </div>

            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <input
                type="search"
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  setVisibleLimit(30);
                }}
                placeholder="Filter this list…"
                aria-label="Filter companies table"
                className="h-8 min-w-0 basis-full rounded-lg border sm:basis-auto sm:w-44 border-[var(--border)] bg-[var(--surface)] px-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--amber-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--amber-border)]"
              />

              <select
                aria-label="Sort companies"
                value={`${sortKey}:${sortDir}`}
                onChange={(e) => {
                  const [k, d] = e.target.value.split(":") as [IndexSortKey, "asc" | "desc"];
                  setSortKey(k);
                  setSortDir(d);
                }}
                className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-0 text-xs leading-normal sm:flex-none text-[var(--text-secondary)] focus:border-[var(--amber-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--amber-border)] @min-[642px]/explore:hidden"
              >
                {availableColumns.flatMap(({ key, label }) => key ? (
                  (["desc", "asc"] as const).map((direction) => (
                    <option key={`${key}:${direction}`} value={`${key}:${direction}`}>
                      {label} ({key.endsWith("Date")
                        ? direction === "desc" ? "Newest first" : "Oldest first"
                        : direction === "desc" ? "High to low" : "Low to high"})
                    </option>
                  ))
                ) : [])}
              </select>

              {custom && (
                <button type="button" className="btn-pill @max-[642px]/explore:hidden!" aria-expanded={columnsOpen}
                  aria-controls="screen-columns" onClick={() => { setColumnsOpen(!columnsOpen); setScreenerOpen(false); }}>
                  Columns
                </button>
              )}
              <button
                type="button"
                onClick={() => { setScreenerOpen((prev) => !prev); setColumnsOpen(false); }}
                aria-expanded={screenerOpen}
                aria-controls="explore-filters"
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors cursor-pointer ${
                  screenerOpen || hasCustomScreen
                    ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                Filters
                {activeFilterCount > 0 && (
                  <span className="font-mono-num rounded-full bg-[var(--cta-bg)] px-1.5 py-0.5 text-2xs font-semibold text-[var(--cta-fg)]">
                    {activeFilterCount}
                  </span>
                )}
              </button>
            </div>
          </div>

          <GuestWatchlistBanner count={watchlist.tickers.length} minCount={watchlistOnly ? 1 : 2} />

          {custom && columnsOpen && (
            <fieldset id="screen-columns" className="card mb-3 grid grid-cols-4 @max-[642px]/explore:hidden gap-x-4 gap-y-1 p-4 text-xs">
              <legend className="sr-only">Visible metrics</legend>
              {optional.map(({ key, label, tip }) => key && (
                <label key={key} title={tip} className="inline-flex cursor-pointer items-center gap-2 py-1">
                  <input type="checkbox" className="accent-[var(--amber)]"
                    checked={metrics.includes(key) || key === sortKey}
                    onChange={e => chooseMetrics(e.target.checked ? [...metrics, key] : metrics.filter(k => k !== key))} />
                  {label}
                </label>
              ))}
              <button type="button" className="col-start-4 justify-self-end font-medium text-[var(--amber)] hover:underline" onClick={() => chooseMetrics(initialMetrics)}>Reset columns</button>
            </fieldset>
          )}
          {/* One swipeable row on narrow screens; wraps once there is room */}
          <div
            role="group"
            aria-label="Discovery lenses"
            className="lens-scroller -mx-4 mb-2 flex items-center gap-2 overflow-x-auto px-4 py-1 sm:mx-0 sm:mb-3 sm:flex-wrap sm:overflow-visible sm:px-0"
          >
            {DISCOVERY_LENSES.map((lens) => {
              const isSelected = activeLensId === lens.id;
              const matchCount = lensCounts.get(lens.id) ?? 0;
              return (
                <button
                  key={lens.id}
                  type="button"
                  onClick={() => selectLens(lens.id)}
                  aria-pressed={isSelected}
                  title={isSelected ? `Clear ${lens.title} filter` : lens.subtitle}
                  className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    isSelected
                      ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                      : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span>{lens.title}</span>
                  {isSelected ? (
                    <X className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
                  ) : (
                    <span className="font-mono-num text-2xs text-[var(--text-muted)]">
                      {matchCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Consolidated Filters Drawer (Presets, Sector, Fundamentals, Grouping) */}
          <div id="explore-filters">
          {screenerOpen && (
            <ExploreScreenerDrawer
              key={sessionUserId ?? "guest"}
              sectors={sectors}
              selectedSector={selectedSector}
              selectedMarket={selectedMarket}
              minFcfMargin={minFcfMargin}
              maxSbcPct={maxSbcPct}
              maxImplied={maxImplied}
              maxDilution={maxDilution}
              minMarketCapB={minMarketCapB}
              minShareholderYield={minShareholderYield}
              maxPtbv={maxPtbv}
              minRotce={minRotce}
              maxPffo={maxPffo}
              minThesisIrr={minThesisIrr}
              groupBySector={groupBySector}
              hasCustomScreen={hasCustomScreen}
              savedScreens={savedScreens}
              onSaveScreen={async (name) => {
                const filters = {
                  view: { lens: activeLensId ?? "all", sort: sortKey, dir: sortDir, query: filter, watchlist: watchlistOnly },
                  ...(groupBySector ? { group: "sector" as const } : {}),
                  ...(selectedSector !== "All" ? { sector: selectedSector } : {}),
                  ...(selectedMarket !== "All" ? { market: selectedMarket } : {}),
                  ...(minFcfMargin.trim() ? { fcf: minFcfMargin.trim() } : {}),
                  ...(maxSbcPct.trim() ? { sbc: maxSbcPct.trim() } : {}),
                  ...(maxImplied.trim() ? { imp: maxImplied.trim() } : {}),
                  ...(maxDilution.trim() ? { dil: maxDilution.trim() } : {}),
                  ...(minMarketCapB.trim() ? { cap: minMarketCapB.trim() } : {}),
                  ...(minShareholderYield.trim() ? { minShareholderYield: minShareholderYield.trim() } : {}),
                  ...(maxPtbv.trim() ? { maxPtbv: maxPtbv.trim() } : {}),
                  ...(minRotce.trim() ? { minRotce: minRotce.trim() } : {}),
                  ...(maxPffo.trim() ? { maxPffo: maxPffo.trim() } : {}),
                  ...(minThesisIrr.trim() ? { minThesisIrr: minThesisIrr.trim() } : {}),
                };
                const library = screenLibrary.current;
                if (!library || library.userId !== sessionUserId || !hasCustomScreen) {
                  return "Add a filter and try saving again.";
                }
                const { signal } = library.controller;
                let screen: SavedScreen;
                if (sessionUserId) {
                  const res = await fetch("/api/saved-screens", {
                    method: "POST",
                    signal,
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ name, filters }),
                  });
                  const data = await res.json();
                  if (!res.ok || !data?.screen) {
                    return typeof data?.error === "string" ? data.error : "Could not save the screen. Try again.";
                  }
                  screen = data.screen;
                } else {
                  if (library.screens.length >= MAX_SAVED_SCREENS) {
                    return `You can save up to ${MAX_SAVED_SCREENS} screens. Delete an older one first.`;
                  }
                  screen = { id: `local_${Date.now()}`, name, filters, updatedAt: new Date().toISOString() };
                }
                if (!signal.aborted) updateScreenLibrary([screen, ...library.screens.filter(s => s.id !== screen.id)]);
              }}
              onDeleteScreen={async (id) => {
                const library = screenLibrary.current;
                if (!library || library.userId !== sessionUserId) return;
                const { signal } = library.controller;
                if (sessionUserId && !id.startsWith("local_")) {
                  const res = await fetch(`/api/saved-screens?id=${encodeURIComponent(id)}`, {
                    method: "DELETE",
                    signal,
                  });
                  if (!res.ok) throw new Error("Could not delete the screen.");
                }
                if (!signal.aborted) updateScreenLibrary(library.screens.filter(s => s.id !== id));
              }}
              onApplySavedScreen={(screen) => {
                const view = screen.filters.view;
                if (view) {
                  const lens = DISCOVERY_LENSES.find(item => item.id === view.lens) ?? null;
                  const key = sortableKeys(lens?.id ?? null).find(key => key === view.sort);
                  setActiveLensId(lens?.id ?? null);
                  setSortKey(key ?? lens?.defaultSortKey ?? "marketCap");
                  setSortDir(view.dir);
                  setFilter(view.query);
                  setWatchlistOnly(view.watchlist);
                }
                setSelectedSector(screen.filters.sector ?? "All");
                setSelectedMarket(screen.filters.market ?? "All");
                setGroupBySector(screen.filters.group === "sector");
                setMinFcfMargin(screen.filters.fcf ?? "");
                setMaxSbcPct(screen.filters.sbc ?? "");
                setMaxImplied(screen.filters.imp ?? "");
                setMaxDilution(screen.filters.dil ?? "");
                setMinMarketCapB(screen.filters.cap ?? "");
                setMinShareholderYield(screen.filters.minShareholderYield ?? "");
                setMaxPtbv(screen.filters.maxPtbv ?? "");
                setMinRotce(screen.filters.minRotce ?? "");
                setMaxPffo(screen.filters.maxPffo ?? "");
                setMinThesisIrr(screen.filters.minThesisIrr ?? "");
                setVisibleLimit(30);
              }}
              onChangeSector={(value) => {
                setSelectedSector(value);
                setVisibleLimit(30);
              }}
              onChangeMarket={(value) => {
                setSelectedMarket(value);
                setVisibleLimit(30);
              }}
              onChangeMinFcf={(value) => {
                setMinFcfMargin(value);
                setVisibleLimit(30);
              }}
              onChangeMaxSbc={(value) => {
                setMaxSbcPct(value);
                setVisibleLimit(30);
              }}
              onChangeMaxImplied={(value) => {
                setMaxImplied(value);
                setVisibleLimit(30);
              }}
              onChangeMaxDilution={(value) => {
                setMaxDilution(value);
                setVisibleLimit(30);
              }}
              onChangeMinCapB={(value) => {
                setMinMarketCapB(value);
                setVisibleLimit(30);
              }}
              onChangeMinShareholderYield={(value) => {
                setMinShareholderYield(value);
                setVisibleLimit(30);
              }}
              onChangeMaxPtbv={(value) => {
                setMaxPtbv(value);
                setVisibleLimit(30);
              }}
              onChangeMinRotce={(value) => {
                setMinRotce(value);
                setVisibleLimit(30);
              }}
              onChangeMaxPffo={(value) => {
                setMaxPffo(value);
                setVisibleLimit(30);
              }}
              onChangeMinThesisIrr={(value) => {
                setMinThesisIrr(value);
                setVisibleLimit(30);
              }}
              onToggleGroupBySector={() => setGroupBySector((prev) => !prev)}
              onApplyPreset={(preset) => {
                setSelectedSector(preset.values.sector ?? "All");
                setSelectedMarket("All");
                setMinFcfMargin(preset.values.fcf ?? "");
                setMaxSbcPct(preset.values.sbc ?? "");
                setMaxImplied(preset.values.imp ?? "");
                setMaxDilution(preset.values.dil ?? "");
                setMinMarketCapB(preset.values.cap ?? "");
                setMinShareholderYield(preset.values.minShareholderYield ?? "");
                setMaxPtbv(preset.values.maxPtbv ?? "");
                setMinRotce(preset.values.minRotce ?? "");
                setMaxPffo(preset.values.maxPffo ?? "");
                setMinThesisIrr(preset.values.minThesisIrr ?? "");
                setVisibleLimit(30);
              }}
              onResetAll={() => {
                setSelectedSector("All");
                setSelectedMarket("All");
                setGroupBySector(false);
                setMinFcfMargin("");
                setMaxSbcPct("");
                setMaxImplied("");
                setMaxDilution("");
                setMinMarketCapB("");
                setMinShareholderYield("");
                setMaxPtbv("");
                setMinRotce("");
                setMaxPffo("");
                setMinThesisIrr("");
              }}
            />
          )}
          </div>

          <div
            tabIndex={0}
            role="region"
            aria-labelledby="coverage-caption"
            className="amber-table-wrapper"
          >
            <table className="amber-table amber-table--list">
              <thead>
                <tr>
                  <th scope="col">Company</th>
                  {sortColumns.map((col) => {
                    const isSorted = Boolean(col.key) && sortKey === col.key;
                    return (
                      <th
                        key={col.label}
                        scope="col"
                        data-sorted={isSorted}
                        data-gap={isDefaultLens && col.key === "fairValueUpsidePct" ? true : undefined}
                        className={col.alignLeft ? "!text-left" : undefined}
                        aria-sort={
                          col.key
                            ? isSorted
                              ? sortDir === "desc"
                                ? "descending"
                                : "ascending"
                              : "none"
                            : undefined
                        }
                      >
                        {col.key ? (
                          <button
                            type="button"
                            onClick={() => toggleSort(col.key!)}
                            title={col.tip}
                            className={`inline-flex items-center gap-1 transition-colors cursor-pointer ${
                              isSorted
                                ? "font-semibold text-[var(--text-primary)]"
                                : "hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {col.label}
                            {isSorted && (
                              sortDir === "desc" ? (
                                <ArrowDown className="h-3 w-3" />
                              ) : (
                                <ArrowUp className="h-3 w-3" />
                              )
                            )}
                          </button>
                        ) : (
                          <span>{col.label}</span>
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {needsFullCatalog ? (
                  <>
                    {initialView && visibleRows.map((c) => renderRow(c))}
                    <tr>
                      <td colSpan={colCount} className="!py-12 !text-center text-sm text-[var(--text-secondary)]">
                        <div role="status">
                          {catalogFailed ? (
                            <>Could not load all companies. <button type="button" className="underline cursor-pointer" onClick={() => setCatalogFailed(false)}>Try again</button></>
                          ) : "Loading companies…"}
                        </div>
                      </td>
                    </tr>
                  </>
                ) : rows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={colCount}
                      className="!py-12 !text-center whitespace-normal! wrap-anywhere text-sm text-[var(--text-secondary)]"
                    >
                      <p>
                        {emptyWatchlist
                          ? "Your watchlist is empty. Star a company to track it here."
                          : filter.trim() ? <>No matches for “{filter.trim()}” in this list.</>
                          : "No companies match the active filters."}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          if (emptyWatchlist) {
                            setWatchlistOnly(false);
                            return;
                          }
                          if (filter.trim()) {
                            setFilter("");
                            setVisibleLimit(30);
                            return;
                          }
                          setFilter("");
                          setWatchlistOnly(false);
                          selectLens(null);
                          setSelectedSector("All");
                          setSelectedMarket("All");
                          setGroupBySector(false);
                          setMinFcfMargin("");
                          setMaxSbcPct("");
                          setMaxImplied("");
                          setMaxDilution("");
                          setMinMarketCapB("");
                          setMinShareholderYield("");
                          setMaxPtbv("");
                          setMinRotce("");
                          setMaxPffo("");
                          setMinThesisIrr("");
                        }}
                        className="mt-3 inline-flex h-8 items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-xs font-medium text-[var(--amber)] hover:border-[var(--amber-border)] cursor-pointer"
                      >
                        {emptyWatchlist ? "Browse companies" : filter.trim() ? "Clear search" : "Reset filters"}
                      </button>
                    </td>
                  </tr>
                ) : groupBySector
                  ? groupedBySector.map(([sector, sectorRows]) => (
                      <Fragment key={sector}>
                        <tr>
                          <td
                            colSpan={colCount}
                            className="!bg-[var(--surface-subtle)] !py-2 !text-left text-2xs font-semibold text-[var(--text-muted)]"
                          >
                            {sector}
                          </td>
                        </tr>
                        {sectorRows.map((c) => renderRow(c))}
                      </Fragment>
                    ))
                  : visibleRows.map((c) => renderRow(c))}
              </tbody>
            </table>
          </div>

          {!needsFullCatalog && resultCount > visibleLimit && (
            <div className="mt-4 flex flex-col items-center gap-2">
              <p className="font-mono-num text-2xs text-[var(--text-muted)]" aria-live="polite">
                Showing {visibleLimit} of {resultCount}
              </p>
              <button
                type="button"
                onClick={() => setVisibleLimit((prev) => prev + 40)}
                className="inline-flex h-9 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--amber)] cursor-pointer"
              >
                Show {Math.min(40, resultCount - visibleLimit)} more
                <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
        </section>

        {footerDisclosure}
        <SiteFooter className={footerDisclosure ? "mt-6" : "mt-24"} />
      </main>
    </div>
  );
}

function Sparkline({ values }: { values: (number | null)[] }) {
  const valid = values.filter(v => v != null);
  if (valid.length < 2) return null;
  const min = Math.min(...valid), max = Math.max(...valid);
  const x = (i: number) => 2 + i * 80 / (values.length - 1);
  const y = (n: number) => max === min ? 12 : 21 - 18 * (n - min) / (max - min);
  return (
    <svg viewBox="0 0 84 24" className="mt-1 h-6 w-full text-[var(--amber)]" aria-hidden="true">
      {values.map((v, i) => {
        if (v == null) return null;
        const prev = values[i - 1];
        return <g key={i}>
          {prev != null && <line x1={x(i-1)} y1={y(prev)} x2={x(i)} y2={y(v)} stroke="currentColor" strokeWidth="1.7" />}
          <circle cx={x(i)} cy={y(v)} r={i === values.length-1 ? 2 : 1} fill="currentColor" />
        </g>;
      })}
    </svg>
  );
}

function FeaturedCompanies({ entries }: { entries: ExploreEntry[] }) {
  const featured = featuredTickers.flatMap(ticker => {
    const entry = entries.find(e => e.ticker === ticker);
    return entry?.officialValuation?.status === "valued" ? [entry] : [];
  }).slice(0, 3);
  if (!featured.length) return null;
  return (
    <ul aria-label="Example companies" className="mt-4 flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1 lg:grid lg:grid-cols-3">
      {featured.map(c => {
        const valuation = c.officialValuation;
        if (valuation?.status !== "valued") return null;
        const gap = valuation.comparison.upside * 100;
        const history = c.highlights ?? [];
        return (
          <li key={c.ticker} className="min-w-0 w-[92%] max-w-96 shrink-0 snap-start sm:w-[22rem] lg:w-full">
            <Link href={`/t/${c.ticker}`} prefetch={false}
              title={`Valued ${shortDate(valuation.valuationDate)}`} suppressHydrationWarning
              className="card group block h-full p-3 transition-colors hover:border-[var(--amber-border)] sm:p-4">
              <span className="flex items-center gap-2 text-xs">
                <strong className="font-ticker group-hover:text-[var(--amber)]">{c.ticker}</strong>
                <span className="truncate text-[var(--text-secondary)]">{c.name}</span>
              </span>
              <span className="mt-3 flex items-center justify-between gap-1 tabular-nums max-[370px]:[&_strong]:text-sm">
                <span className="text-xs text-[var(--text-secondary)]">Close <ShortDate iso={valuation.comparison.date} /><strong className="block text-base min-[370px]:text-lg text-[var(--text-primary)]">{formatSharePrice(valuation.comparison.price)}</strong></span>
                <span className="text-xs text-[var(--text-secondary)]">Fair value<strong className="block text-base min-[370px]:text-lg text-[var(--text-primary)]">{formatSharePrice(valuation.fairValue)}</strong></span>
                <span className="text-right text-xs text-[var(--text-secondary)]">{gap < 0 ? "Downside" : "Upside"}<strong className={`block text-base min-[370px]:text-lg ${upsideTone(gap)}`}>{formatSignedUpside(gap)}</strong></span>
              </span>
              <span className="mt-3 grid grid-cols-3 gap-1 sm:gap-3 border-t border-[var(--border)] pt-2">
                {([
                  ["Rev growth", c.salesGrowth, "revenue"],
                  ["FCF margin", history.at(-1)?.trueMargin, "trueMargin"],
                  ["ROIC", c.roic, "roic"],
                ] as const).map(([label, value, key]) => (
                  <span key={key} className="text-xs text-[var(--text-secondary)]" title={`${key === "revenue" ? "Annualized revenue growth" : key === "trueMargin" ? "Free cash flow margin, net of stock compensation" : label}${history.length > 1 ? `, FY${String(history[0].year).slice(-2)}–FY${String(history.at(-1)!.year).slice(-2)}` : ""}`}>
                    {label}<strong className="block text-sm tabular-nums text-[var(--text-primary)]">{formatPct(value, key === "revenue")}</strong>
                    <Sparkline values={history.map(p => p[key])} />
                  </span>
                ))}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function upsideTone(pct: number): string {
  return pct >= 10 ? "text-[var(--positive)]" : pct <= -10 ? "text-[var(--negative)]" : "text-[var(--text-primary)]";
}

function formatSignedUpside(pct: number): string {
  const digits = Math.abs(pct) >= 100 ? 0 : 1;
  const shown = Number(pct.toFixed(digits));
  return `${shown > 0 ? "+" : shown < 0 ? "\u2212" : ""}${Math.abs(shown).toFixed(digits)}%`;
}
