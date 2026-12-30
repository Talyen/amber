"use client";

import { ShortDate } from "@/components/ShortDate";
import { withoutTrailingDate } from "@/lib/display-date";
import { rangeProgressStyle } from "@/lib/range-progress";
import Link from "next/link";
import { createCompanySearch } from "@/lib/company-search";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  X,
  AlertTriangle,
  ArrowRight,
  Bookmark,
  Check,
  Download,
  DollarSign,
  FileDiff,
  Link2,
  Percent,
  Trophy,
  Upload,
  UserCheck,
} from "lucide-react";
import { isFreshPriceDate } from "@/lib/market-price";
import type { PortfolioEntry } from "@/data/search-index";
import { authClient } from "@/lib/auth-client";
import { useWatchlist } from "@/lib/watchlist";
import { useSavedValuationPresets } from "@/lib/use-saved-valuation-presets";
import { openAuthDialog } from "@/components/AuthButton";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { MetricHint } from "@/components/MetricHint";
import { formatAllocationPct, formatPct, scenarioIrrLabel, formatSharePrice, impliedFiveYearIrrPct } from "@/lib/finance";
import { formatInsiderName, formatInsiderTitle } from "@/lib/insider-format";

import type { ExistingArenaPortfolio } from "@/components/LockPortfolioModal";
import { UpsidePill } from "@/components/UpsidePill";

const LockPortfolioModal = dynamic(
  () => import("@/components/LockPortfolioModal").then((m) => m.LockPortfolioModal),
  { ssr: false }
);
const PortfolioStressPanel = dynamic(
  () => import("@/components/PortfolioStressPanel").then((m) => m.PortfolioStressPanel)
);
import {
  MAX_PORTFOLIO_HOLDINGS,
  PORTFOLIO_HOLDING_LIMIT_MESSAGE,
  STARTER_PORTFOLIO_TICKERS,
  parsePortfolioDraft,
  parsePortfolioHoldings,
  portfolioDraftKey,
  portfolioWeightsUrl,
  type PortfolioDraft,
} from "@/lib/portfolio-link";
import { parseBrokerageCsv } from "@/lib/portfolio-csv";
import {
  computePortfolioThesisSummary,
} from "@/lib/valuation-presets";

const CATALOG_ERROR = "Could not load the company list.";
const STARTER_TICKERS: string[] = [...STARTER_PORTFOLIO_TICKERS];

interface PortfolioSignalsSnapshot {
  key: string;
  diffs: Array<{
    id: string;
    ticker: string;
    filingType: string;
    filingDate: string;
    section: string;
    materiality: string;
    headline: string;
    summary: string;
  }>;
  insiderBuys: Array<{
    id: string;
    ticker: string;
    filingDate: string;
    insiderName: string;
    insiderTitle: string;
    totalValue: number;
  }>;
}

const PORTFOLIO_ACCOUNT_CACHE_MS = 5 * 60 * 1000;
let cachedArenaMe: { userId: string; portfolio: ExistingArenaPortfolio | null; fetchedAt: number } | null = null;
if (typeof window !== "undefined") {
  // Entries also change from Settings, while this page is not mounted.
  for (const event of ["amber:arena-updated", "amber:profile-updated"]) {
    window.addEventListener(event, () => { cachedArenaMe = null; });
  }
}
let cachedAccountPortfolio: { userId: string; portfolio: PortfolioDraft | null; fetchedAt: number } | null = null;

interface PortfolioAnalyzerProps {
  entries: PortfolioEntry[];
  valuationAsOf: number;
  partialCatalog?: boolean;
  initialStarterSignals?: PortfolioSignalsSnapshot;
}

export function PortfolioAnalyzer({
  entries,
  valuationAsOf,
  partialCatalog = false,
  initialStarterSignals,
}: PortfolioAnalyzerProps) {
  const { data: session } = authClient.useSession();
  const sessionUserId = session?.user?.id ?? null;
  return (
    <PortfolioSession
      key={sessionUserId ? `account:${sessionUserId}` : "guest"}
      entries={entries}
      valuationAsOf={valuationAsOf}
      partialCatalog={partialCatalog}
      initialStarterSignals={initialStarterSignals}
      sessionUserId={sessionUserId}
    />
  );
}

function PortfolioSession({
  entries: initialEntries,
  valuationAsOf,
  partialCatalog = false,
  initialStarterSignals,
  sessionUserId,
}: PortfolioAnalyzerProps & { sessionUserId: string | null }) {
  const watchlist = useWatchlist();
  const [entries, setEntries] = useState<PortfolioEntry[]>(initialEntries);
  const [catalogLoaded, setCatalogLoaded] = useState(!partialCatalog);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const catalogPromiseRef = useRef<Promise<Map<string, PortfolioEntry> | null> | null>(null);
  const byTicker = useMemo(
    () => new Map(entries.map((e) => [e.ticker, e])),
    [entries]
  );
  const byTickerRef = useRef(byTicker);
  const catalogLoadedRef = useRef(catalogLoaded);

  const ensureFullCatalog = useCallback((): Promise<Map<string, PortfolioEntry> | null> => {
    if (catalogLoadedRef.current) return Promise.resolve(byTickerRef.current);
    if (!catalogPromiseRef.current) {
      setCatalogFailed(false);
      catalogPromiseRef.current = fetch("/api/search-index/portfolio", { signal: AbortSignal.timeout(15_000) })
        .then((res) => (res.ok ? (res.json() as Promise<{ entries?: PortfolioEntry[] }>) : null))
        .then((data) => {
          const rows = data?.entries;
          if (!Array.isArray(rows) || rows.length === 0) throw new Error(CATALOG_ERROR);
          const fullMap = new Map(rows.map((e) => [e.ticker, e]));
          byTickerRef.current = fullMap;
          catalogLoadedRef.current = true;
          setEntries(rows);
          setCatalogLoaded(true);
          return fullMap;
        })
        .catch(() => {
          catalogPromiseRef.current = null;
          setCatalogFailed(true);
          return null;
        });
    }
    return catalogPromiseRef.current;
  }, []);

  const [addQuery, setAddQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const tickerInput = useRef<HTMLInputElement>(null);
  const [pasteInput, setPasteInput] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const pasteField = useRef<HTMLTextAreaElement>(null);
  function openImport() {
    void ensureFullCatalog();
    setImportOpen(true);
    requestAnimationFrame(() => {
      pasteField.current?.focus({ preventScroll: true });
      pasteField.current?.scrollIntoView({ block: "center" });
    });
  }
  const [holdingsMessage, setHoldingsMessage] = useState<string | null>(null);
  const importAttempt = useRef(0);
  const csvInputRef = useRef<HTMLInputElement>(null);
  const [inputMode, setInputMode] = useState<"weight" | "dollars">("weight");
  const [weights, setWeights] = useState<Record<string, number>>({});
  const [dollars, setDollars] = useState<Record<string, number>>({});
  const [sharedTickers, setSharedTickers] = useState<string[] | null>(null);
  const [myArena, setMyArena] = useState<ExistingArenaPortfolio | null | undefined>(undefined);
  const [arenaReadFailed, setArenaReadFailed] = useState(false);
  const [arenaReadAttempt, setArenaReadAttempt] = useState(0);
  const [initialLocation, setInitialLocation] = useState<{
    addTicker?: string;
    hasDraft?: boolean;
    hasSharedLink: boolean;
    draftKey: string;
  } | null>(null);
  const [accountLoad, setAccountLoad] = useState<"loading" | "ready" | "failed">("loading");
  const [accountLoadAttempt, setAccountLoadAttempt] = useState(0);
  const waitingForAccount = Boolean(sessionUserId && (
    !initialLocation || (!initialLocation.hasSharedLink && !initialLocation.hasDraft && accountLoad !== "ready")
  ));
  const editedVersion = useRef(0);
  const savedVersionRef = useRef(-1);
  const [linkStatus, setLinkStatus] = useState<"idle" | "copied" | "failed">("idle");
  const savedPresets = useSavedValuationPresets(sessionUserId);
  const [portfolioSaveStatus, setPortfolioSaveStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [portfolioSaveError, setPortfolioSaveError] = useState<string | null>(null);
  const [signalAttempt, setSignalAttempt] = useState(0);
  const [signalsState, setSignalsState] = useState<PortfolioSignalsSnapshot & { failed?: boolean }>(() =>
    initialStarterSignals ?? { key: "", diffs: [], insiderBuys: [] }
  );

  // Fetch signed-in user's Arena status banner
  useEffect(() => {
    if (!sessionUserId) {
      cachedArenaMe = null;
      return;
    }
    if (
      arenaReadAttempt === 0 &&
      cachedArenaMe?.userId === sessionUserId &&
      Date.now() - cachedArenaMe.fetchedAt < PORTFOLIO_ACCOUNT_CACHE_MS
    ) {
      const cached = cachedArenaMe.portfolio;
      queueMicrotask(() => setMyArena(cached));
      return;
    }
    const controller = new AbortController();
    fetch("/api/arena/me", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) })
      .then(async (res) => {
        if (!res.ok) throw new Error("Arena entry unavailable");
        const data: { portfolio?: ExistingArenaPortfolio | null } = await res.json();
        if (data.portfolio === undefined) throw new Error("Missing Arena entry");
        if (!controller.signal.aborted) {
          cachedArenaMe = { userId: sessionUserId, portfolio: data.portfolio, fetchedAt: Date.now() };
          setMyArena(data.portfolio);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setArenaReadFailed(true);
      });
    return () => controller.abort();
  }, [sessionUserId, arenaReadAttempt]);

  const applyPortfolio = useCallback((portfolio: PortfolioDraft) => {
    setSharedTickers(portfolio.holdings.map((item) => item.ticker));
    setInputMode(portfolio.inputMode);
    const values = Object.fromEntries(portfolio.holdings.map((item) => [item.ticker, item.value]));
    setDollars(portfolio.inputMode === "dollars" ? values : {});
    setWeights(portfolio.inputMode === "weight" ? values : {});
  }, []);

  useEffect(() => {
    if (initialLocation) return;
    let active = true;
    const finish = (
      catalog: Map<string, PortfolioEntry>,
      raw: string | null,
      rawDraft: string | null,
      addTicker: string | undefined,
      draftKey: string,
    ) => {
      if (!active) return;
      const draft = rawDraft ? parsePortfolioDraft(rawDraft, catalog) : null;
      if (editedVersion.current === 0) {
        if (draft) {
          editedVersion.current++;
          applyPortfolio(draft);
        } else if (raw !== null) {
          const parsed = parsePortfolioHoldings(raw, catalog);
          applyPortfolio({
            inputMode: "weight",
            holdings: [...parsed].map(([ticker, value]) => ({ ticker, value })),
          });
          const unavailable = [...new Set(raw.split(",").map(pair => pair.split(":")[0].trim().toUpperCase())
            .filter(ticker => ticker && !catalog.has(ticker)))];
          if (unavailable.length) setHoldingsMessage(`Unavailable shared holdings: ${unavailable.join(", ")}.`);
        }
      }

      setInitialLocation({
        addTicker: raw === null && addTicker && catalog.has(addTicker) ? addTicker : undefined,
        hasDraft: draft !== null,
        hasSharedLink: raw !== null,
        draftKey,
      });
    };

    queueMicrotask(() => {
      if (!active) return;
      const params = new URLSearchParams(window.location.search);
      const raw = params.get("h");
      const addTicker = params.get("add")?.trim().toUpperCase();
      const draftKey = portfolioDraftKey(sessionUserId, params);
      let rawDraft: string | null = null;
      try {
        rawDraft = window.sessionStorage.getItem(draftKey);
      } catch {
        // The portfolio still works when browser storage is unavailable.
      }
      const catalog = byTickerRef.current;
      let missingTicker = Boolean(addTicker && !catalog.has(addTicker));
      if (!missingTicker && raw) {
        missingTicker = raw
          .split(",")
          .map((pair) => pair.split(":")[0].trim().toUpperCase())
          .some((ticker) => Boolean(ticker) && !catalog.has(ticker));
      }
      if (!missingTicker && rawDraft) {
        try {
          const parsedDraft = JSON.parse(rawDraft) as { holdings?: Array<{ ticker?: string }> };
          if (Array.isArray(parsedDraft?.holdings)) {
            missingTicker = parsedDraft.holdings.some(
              (item) => typeof item?.ticker === "string" && !catalog.has(item.ticker.trim().toUpperCase())
            );
          }
        } catch {
          // Malformed draft will be ignored by parsePortfolioDraft.
        }
      }

      if (!catalogLoadedRef.current && missingTicker) {
        // Revisit the original draft only after the complete catalog arrives.
        void ensureFullCatalog();
      } else {
        finish(catalog, raw, rawDraft, addTicker, draftKey);
      }
    });
    return () => { active = false; };
  }, [applyPortfolio, ensureFullCatalog, sessionUserId, catalogLoaded, initialLocation]);

  useEffect(() => {
    if (!sessionUserId) {
      cachedAccountPortfolio = null;
      return;
    }
    if (!initialLocation || initialLocation.hasSharedLink || initialLocation.hasDraft ||
      editedVersion.current > 0 || savedVersionRef.current >= 0) return;
    const controller = new AbortController();
    const loadPortfolio =
      cachedAccountPortfolio?.userId === sessionUserId &&
      Date.now() - cachedAccountPortfolio.fetchedAt < PORTFOLIO_ACCOUNT_CACHE_MS
        ? Promise.resolve({ authenticated: true, portfolio: cachedAccountPortfolio.portfolio })
        : fetch("/api/portfolio", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) })
            .then((res) => {
              if (!res.ok) throw new Error("Could not load your portfolio.");
              return res.json() as Promise<{ authenticated?: boolean; portfolio?: PortfolioDraft | null }>;
            })
            .then((data) => {
              if (data?.authenticated && data.portfolio !== undefined) {
                cachedAccountPortfolio = { userId: sessionUserId, portfolio: data.portfolio, fetchedAt: Date.now() };
              }
              return data;
            });
    loadPortfolio
      .then(async (data) => {
        if (controller.signal.aborted) return;
        if (!data?.authenticated || data.portfolio === undefined) throw new Error("Could not load your portfolio.");
        if (!data.portfolio) {
          setAccountLoad("ready");
          return;
        }
        let catalog = byTickerRef.current;
        if (!catalogLoadedRef.current && data.portfolio.holdings.some((item) => !catalog.has(item.ticker))) {
          const fullMap = await ensureFullCatalog();
          if (controller.signal.aborted) return;
          if (!fullMap) throw new Error(CATALOG_ERROR);
          catalog = fullMap;
        }
        const valid = data.portfolio.holdings.filter((item) => catalog.has(item.ticker));
        const { addTicker } = initialLocation;
        if (addTicker && !valid.some(({ ticker }) => ticker === addTicker)) {
          if (valid.length < MAX_PORTFOLIO_HOLDINGS) {
            valid.push({ ticker: addTicker, value: data.portfolio.inputMode === "dollars" ? 10_000 : 10 });
          } else {
            setHoldingsMessage(PORTFOLIO_HOLDING_LIMIT_MESSAGE);
          }
        }
        applyPortfolio({ ...data.portfolio, holdings: valid });
        setAccountLoad("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setAccountLoad("failed");
      });
    return () => controller.abort();
  }, [applyPortfolio, ensureFullCatalog, sessionUserId, initialLocation, accountLoadAttempt]);

  const addTicker = initialLocation?.addTicker;
  const activeTickers = useMemo(() => {
    if (sharedTickers !== null) return sharedTickers;
    const base = watchlist.tickers.length > 0 ? watchlist.tickers : STARTER_TICKERS;
    return addTicker && !base.includes(addTicker) && base.length < MAX_PORTFOLIO_HOLDINGS ? [addTicker, ...base] : base;
  }, [addTicker, sharedTickers, watchlist.tickers]);
  const missingHoldings = !catalogLoaded && activeTickers.some(ticker => !byTicker.has(ticker));
  const waitingForCatalog = !initialLocation || (!waitingForAccount && missingHoldings);
  useEffect(() => {
    if (initialLocation && !waitingForAccount && missingHoldings) void ensureFullCatalog();
  }, [initialLocation, waitingForAccount, missingHoldings, ensureFullCatalog]);
  const usingStarter = sharedTickers === null && !addTicker && watchlist.tickers.length === 0;

  const holdings = useMemo(
    () =>
      activeTickers
        .map((t) => byTicker.get(t))
        .filter((x): x is PortfolioEntry => Boolean(x)),
    [activeTickers, byTicker]
  );

  const holdingsKey = [...holdings.map((h) => h.ticker)].sort().join(",");
  const holdingSignals = signalsState.key === holdingsKey ? signalsState : { failed: false, diffs: [], insiderBuys: [] };
  const signalsResolved = signalsState.key === holdingsKey && !signalsState.failed;
  useEffect(() => {
    if (!holdingsKey || waitingForAccount || signalsResolved) return;
    const controller = new AbortController();
    fetch(`/api/portfolio/signals?tickers=${encodeURIComponent(holdingsKey)}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    })
      .then(async res => {
        if (!res.ok) throw new Error("Holdings Radar unavailable");
        const data: Pick<typeof signalsState, "diffs" | "insiderBuys"> = await res.json();
        if (!Array.isArray(data.diffs) || !Array.isArray(data.insiderBuys)) throw new Error("Missing signals");
        if (!controller.signal.aborted) {
          setSignalsState({
            key: holdingsKey,
            diffs: data.diffs,
            insiderBuys: data.insiderBuys,
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setSignalsState({ key: holdingsKey, failed: true, diffs: [], insiderBuys: [] });
      });
    return () => controller.abort();
  }, [holdingsKey, waitingForAccount, signalsResolved, signalAttempt]);

  const draft = useMemo<PortfolioDraft>(() => ({
    inputMode,
    holdings: holdings.map(({ ticker }) => ({
      ticker,
      value: Math.max(0, inputMode === "dollars" ? dollars[ticker] ?? 10_000 : weights[ticker] ?? 10),
    })),
  }), [holdings, inputMode, dollars, weights]);

  useEffect(() => {
    if (waitingForCatalog || !initialLocation || editedVersion.current === 0 || editedVersion.current === savedVersionRef.current) return;
    try {
      window.sessionStorage.setItem(initialLocation.draftKey, JSON.stringify(draft));
    } catch {
      // Keep the in-memory draft available when storage is full or disabled.
    }
  }, [draft, initialLocation, waitingForCatalog]);

  useEffect(() => {
    if (portfolioSaveStatus !== "saved") return;
    const timer = window.setTimeout(() => setPortfolioSaveStatus("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [portfolioSaveStatus]);

  function markPortfolioEdited() {
    setPortfolioSaveStatus(status => status === "saved" ? "idle" : status);
    editedVersion.current++;
    setLinkStatus("idle");
    setPortfolioSaveError(null);
  }

  async function handleSavePortfolio() {
    if (!sessionUserId || !initialLocation || waitingForAccount || portfolioSaveStatus === "saving") return;
    if (draft.holdings.length > MAX_PORTFOLIO_HOLDINGS) {
      setPortfolioSaveError(PORTFOLIO_HOLDING_LIMIT_MESSAGE);
      return;
    }
    const savedVersion = editedVersion.current;
    setPortfolioSaveError(null);
    setPortfolioSaveStatus("saving");
    try {
      const res = await fetch("/api/portfolio", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? "Could not save your portfolio.");
      }
      cachedAccountPortfolio = { userId: sessionUserId, portfolio: draft, fetchedAt: Date.now() };
      setAccountLoad("ready");
      if (!initialLocation.hasSharedLink && savedVersion === editedVersion.current) {
        savedVersionRef.current = savedVersion;
        // Keep the added company once its link parameter is cleared below.
        if (initialLocation.addTicker) applyPortfolio(draft);
        try {
          window.sessionStorage.removeItem(initialLocation.draftKey);
          if (initialLocation.addTicker) {
            const url = new URL(window.location.href);
            url.searchParams.delete("add");
            window.history.replaceState(null, "", url);
            setInitialLocation({
              hasSharedLink: false,
              draftKey: portfolioDraftKey(sessionUserId, url.searchParams),
            });
          }
        } catch {
          // The account save succeeded even if browser storage is unavailable.
        }
      }
      setPortfolioSaveStatus(savedVersion === editedVersion.current ? "saved" : "idle");
    } catch (error) {
      setPortfolioSaveStatus("idle");
      setPortfolioSaveError(error instanceof Error ? error.message : "Could not save your portfolio.");
    }
  }

  const totalDollars = useMemo(() => {
    if (inputMode !== "dollars") return 0;
    return holdings.reduce(
      (sum, h) => sum + Math.max(0, dollars[h.ticker] ?? 10_000),
      0
    );
  }, [holdings, dollars, inputMode]);

  const normalizedWeights = useMemo(() => {
    const raw = holdings.map((h) =>
      inputMode === "dollars"
        ? Math.max(0, dollars[h.ticker] ?? 10_000)
        : weights[h.ticker] ?? 10
    );
    const max = Math.max(1, ...raw);
    const scaled = raw.map((weight) => weight / max);
    const sum = scaled.reduce((a, b) => a + b, 0) || 1;
    return new Map(holdings.map((h, i) => [h.ticker, scaled[i] / sum]));
  }, [holdings, weights, dollars, inputMode]);
  const hasAllocation = [...normalizedWeights.values()].some((weight) => weight > 0);
  const officialSummary = holdings.reduce((summary, holding) => {
    const valuation = holding.officialValuation;
    const weight = normalizedWeights.get(holding.ticker) ?? 0;
    if (valuation?.status !== "valued" || valuation.comparison.price <= 0) return summary;
    return {
      coveredWeight: summary.coveredWeight + weight,
      weightedUpside: summary.weightedUpside + weight * valuation.comparison.upside,
    };
  }, { coveredWeight: 0, weightedUpside: 0 });
  const portfolioUpside = officialSummary.coveredWeight > 0
    ? officialSummary.weightedUpside / officialSummary.coveredWeight * 100
    : null;

  async function copyWeightsLink() {
    try {
      const url = portfolioWeightsUrl(window.location.href, normalizedWeights);
      await navigator.clipboard.writeText(url.href);
      setLinkStatus("copied");
    } catch {
      setLinkStatus("failed");
    }
  }

  const metrics = useMemo(() => {
    let wImplied = 0;
    let wTrueMargin = 0;
    let growthWeight = 0;
    let cashWeight = 0;
    let growthCount = 0;
    let staleQuoteCount = 0;
    let wSbcPct = 0;
    let wDilution = 0;
    let dilutionWeight = 0;
    let highGrowthCount = 0;
    let highSbcCount = 0;
    const sectorWeights = new Map<string, number>();

    for (const h of holdings) {
      const w = normalizedWeights.get(h.ticker) ?? 0;
      if (w <= 0) continue;
      if (!isFreshPriceDate(h.priceAsOf, valuationAsOf)) staleQuoteCount++;
      if (h.impliedCagr !== null) {
        growthWeight += w;
        growthCount++;
        wImplied += h.impliedCagr * w;
        if (h.impliedCagr >= 16) highGrowthCount++;
      }
      if (!h.scenarioBasis.equityLensOnly) {
        cashWeight += w;
        wTrueMargin += h.trueFcfMargin * w;
      }
      if (h.sbcPctRevenue >= 12) highSbcCount++;
      wSbcPct += h.sbcPctRevenue * w;
      if (h.netDilutionCagr !== null) {
        dilutionWeight += w;
        wDilution += h.netDilutionCagr * w;
      }
      sectorWeights.set(h.sector, (sectorWeights.get(h.sector) ?? 0) + w * 100);
    }

    const sectors = [...sectorWeights.entries()].sort((a, b) => b[1] - a[1]);

    const impliedGrowth = growthWeight > 0 ? wImplied / growthWeight : null;
    const cashMargin = cashWeight > 0 ? wTrueMargin / cashWeight : null;
    const flags: Array<{ tone: "warn" | "ok"; text: string }> = [];
    if (staleQuoteCount > 0) {
      flags.push({ tone: "warn", text: `${staleQuoteCount} allocated holding${staleQuoteCount === 1 ? " has a stale or undated closing price" : "s have stale or undated closing prices"}.` });
    }
    if (sectors[0] && sectors[0][1] >= 45) {
      flags.push({
        tone: "warn",
        text: `${sectors[0][1].toFixed(0)}% of your portfolio is concentrated in ${sectors[0][0]}.`,
      });
    }
    if (impliedGrowth !== null && impliedGrowth >= 15) {
      flags.push({
        tone: "warn",
        text: `High expectations bar: weighted implied growth sits at ${formatPct(impliedGrowth)}/yr${highGrowthCount > 0 ? `, with ${highGrowthCount} of ${growthCount} covered holdings at 16%/yr or more` : ""}.`,
      });
    } else if (impliedGrowth !== null) {
      flags.push({
        tone: "ok",
        text: `Reasonable aggregate expectations: weighted implied growth sits at ${formatPct(impliedGrowth)}/yr.`,
      });
    }
    if (highSbcCount >= 2 || wSbcPct >= 10) {
      flags.push({
        tone: "warn",
        text: `Elevated stock-comp drag: weighted SBC is ${formatPct(wSbcPct)} of revenue${highSbcCount > 0 ? `, with ${highSbcCount} holding${highSbcCount === 1 ? "" : "s"} at 12% or more` : ""}.`,
      });
    } else {
      flags.push({
        tone: "ok",
        text: `Weighted SBC burden is ${formatPct(wSbcPct)} of revenue.`,
      });
    }

    return {
      wImplied: impliedGrowth,
      wTrueMargin: cashMargin,
      growthWeight,
      cashWeight,
      wSbcPct,
      wDilution: dilutionWeight > 0 ? wDilution / dilutionWeight : null,
      sectors,
      flags,
    };
  }, [holdings, normalizedWeights, valuationAsOf]);

  const thesisSummary = useMemo(
    () => computePortfolioThesisSummary(holdings, normalizedWeights, savedPresets),
    [holdings, normalizedWeights, savedPresets]
  );

  const allFlags = useMemo(() => {
    if (thesisSummary.trailingCount <= 0) return metrics.flags;
    const trailingTickers = Object.values(thesisSummary.driftByTicker)
      .filter((d) => d.status === "trailing" && (normalizedWeights.get(d.ticker) ?? 0) > 0)
      .map((d) => d.ticker)
      .slice(0, 4);
    return [
      {
        tone: "warn" as const,
        text: `Thesis drift detected: ${thesisSummary.trailingCount} holding${thesisSummary.trailingCount === 1 ? "" : "s"} (${trailingTickers.join(", ")}) currently ${thesisSummary.trailingCount === 1 ? "trails" : "trail"} your saved growth or margin assumptions.`,
      },
      ...metrics.flags,
    ];
  }, [metrics.flags, thesisSummary, normalizedWeights]);
  const warnFlags = allFlags.filter((flag) => flag.tone === "warn");

  const search = useMemo(() => createCompanySearch(entries, { includeSector: false }), [entries]);
  const duplicate = activeTickers.includes(addQuery.trim().toUpperCase());
  const suggestions = useMemo(() => (
    addQuery.trim() && !duplicate ? search(addQuery, 6, new Set(activeTickers)) : []
  ), [addQuery, search, activeTickers, duplicate]);

  function addToPortfolio(ticker: string) {
    if (activeTickers.length >= MAX_PORTFOLIO_HOLDINGS) {
      setHoldingsMessage(PORTFOLIO_HOLDING_LIMIT_MESSAGE);
      return;
    }
    markPortfolioEdited();
    setHoldingsMessage(null);
    // Keep portfolio draft decoupled from the user's global Watchlist
    setSharedTickers((prev) => {
      const base = prev ?? activeTickers;
      return base.includes(ticker) ? base : [...base, ticker];
    });
    setAddQuery("");
  }

  function removeFromPortfolio(ticker: string) {
    if (holdings.length === 1) requestAnimationFrame(() => tickerInput.current?.focus());
    markPortfolioEdited();
    setHoldingsMessage(null);
    setSharedTickers((prev) => {
      const base = prev ?? activeTickers;
      return base.filter((t) => t !== ticker);
    });
  }

  function switchAllocationMode(next: "weight" | "dollars") {
    if (next === inputMode) return;
    markPortfolioEdited();
    const knownTotal = holdings.reduce((sum, h) => sum + (dollars[h.ticker] ?? 0), 0);
    const scale = next === "dollars" && knownTotal > 0 ? knownTotal : 100;
    const values = Object.fromEntries([...normalizedWeights].map(([ticker, fraction]) =>
      [ticker, Number((fraction * scale).toFixed(2))]
    ));
    if (next === "dollars") {
      setDollars(values);
      if (knownTotal === 0 && hasAllocation) {
        setHoldingsMessage("Dollar allocations are scaled to $100. Enter your actual position values to set the portfolio total.");
      }
    } else {
      setDollars(Object.fromEntries(draft.holdings.map(({ ticker, value }) => [ticker, value])));
      setWeights(values);
      setHoldingsMessage(null);
    }
    setInputMode(next);
  }

  async function applyQuickPaste(e: React.FormEvent) {
    e.preventDefault();
    const attempt = ++importAttempt.current;
    const startedAtVersion = editedVersion.current;
    const catalog = catalogLoadedRef.current ? byTickerRef.current : await ensureFullCatalog();
    if (attempt !== importAttempt.current || startedAtVersion !== editedVersion.current) return;
    if (!catalog) {
      setHoldingsMessage(`${CATALOG_ERROR} Try applying the portfolio again.`);
      return;
    }
    const tokens = pasteInput
      .split(/[,\n;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const parsedTickers: string[] = [];
    const parsedWeights: Record<string, number> = {};
    const invalid: string[] = [];

    for (const token of tokens) {
      // Matches "NVDA 30%", "NVDA:30", or "NVDA"
      const m = token.match(/^([A-Za-z0-9.-]{1,10})(?:[\s:=]+(\d+(?:\.\d+)?|\.\d+)\s*%?)?$/);
      if (!m || !catalog.has(m[1].toUpperCase())) {
        invalid.push(token);
        continue;
      }
      const ticker = m[1].toUpperCase();
      if (parsedTickers.includes(ticker)) {
        invalid.push(token);
        continue;
      }
      const weight = m[2] ? Number(m[2]) : 10;
      if (!Number.isFinite(weight)) {
        invalid.push(token);
        continue;
      }
      parsedTickers.push(ticker);
      parsedWeights[ticker] = weight;
    }

    if (invalid.length) {
      setHoldingsMessage(`Could not import ${invalid.join(", ")}. Use each covered ticker once with an optional numeric weight.`);
      return;
    }
    if (parsedTickers.length > MAX_PORTFOLIO_HOLDINGS) {
      setHoldingsMessage(PORTFOLIO_HOLDING_LIMIT_MESSAGE);
      return;
    }
    if (parsedTickers.length > 0) {
      markPortfolioEdited();
      applyPortfolio({
        inputMode: "weight",
        holdings: parsedTickers.map(ticker => ({ ticker, value: parsedWeights[ticker] })),
      });
      setImportOpen(false);
      setPasteInput("");
      setHoldingsMessage(null);
    }
  }

  async function handleCsvUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const attempt = ++importAttempt.current;
    const startedAtVersion = editedVersion.current;
    try {
      const [text, catalog] = await Promise.all([
        file.text(),
        catalogLoadedRef.current ? Promise.resolve(byTickerRef.current) : ensureFullCatalog(),
      ]);
      if (attempt !== importAttempt.current) return;
      if (startedAtVersion !== editedVersion.current) {
        setHoldingsMessage("The portfolio changed while the file was loading. Select the file again to replace your holdings.");
        return;
      }
      if (!catalog) {
        setHoldingsMessage(`${CATALOG_ERROR} Select the file again to retry.`);
        return;
      }
      const known = new Set(catalog.keys());
      const priceMap = new Map<string, number>();
      for (const item of catalog.values()) {
        if (item.scenarioBasis.price > 0) {
          priceMap.set(item.ticker, item.scenarioBasis.price);
        }
      }
      const parsed = parseBrokerageCsv(text, known, priceMap);
      if (parsed.holdings.length > MAX_PORTFOLIO_HOLDINGS) {
        setHoldingsMessage(PORTFOLIO_HOLDING_LIMIT_MESSAGE);
        return;
      }
      const skipped = [
        { tickers: parsed.skippedTickers, reason: "outside Amber coverage" },
        { tickers: parsed.negativeTickers, reason: "negative allocation" },
        { tickers: parsed.missingAllocationTickers, reason: "missing or invalid allocation" },
      ].flatMap(({ tickers, reason }) => tickers.length === 0 ? [] : [
        `${reason} (${tickers.slice(0, 3).join(", ")}${tickers.length > 3 ? ` and ${tickers.length - 3} more` : ""})`,
      ]);
      const skippedNote = skipped.length > 0 ? ` Skipped rows with ${skipped.join(", ")}.` : "";
      if (parsed.holdings.length === 0) {
        setHoldingsMessage(skippedNote
          ? `No positions imported.${skippedNote}`
          : "Could not find recognizable ticker columns in that CSV.");
        return;
      }
      markPortfolioEdited();
      applyPortfolio({ inputMode: parsed.mode, holdings: parsed.holdings });
      setImportOpen(false);
      setHoldingsMessage(
        `Imported ${parsed.holdings.length} holding${parsed.holdings.length === 1 ? "" : "s"} from ${file.name}.${skippedNote}`
      );
    } catch {
      if (attempt !== importAttempt.current || startedAtVersion !== editedVersion.current) return;
      setHoldingsMessage("Could not read that file. Try a standard UTF-8 CSV export.");
    }
  }

  async function handleExportPng() {
    const { exportPortfolioCard } = await import("@/lib/export-card");
    exportPortfolioCard({
      holdings: holdings.map((h) => ({
        ticker: h.ticker,
        weightPct: (normalizedWeights.get(h.ticker) ?? 0) * 100,
        impliedCagr: h.impliedCagr,
        trueFcfMargin: h.scenarioBasis.equityLensOnly ? null : h.trueFcfMargin,
      })),
      weightedGap: officialSummary.coveredWeight > 0 ? officialSummary.weightedUpside / officialSummary.coveredWeight * 100 : null,
      wTrueMargin: metrics.wTrueMargin,
      wSbcPct: metrics.wSbcPct,
      wDilution: metrics.wDilution,
      topSector: metrics.sectors[0] ?? null,
      coveredWeight: officialSummary.coveredWeight,
      cashWeight: metrics.cashWeight,
    });
  }

  const heading = (
    <h1 className="text-3xl font-semibold tracking-[-0.03em] text-[var(--text-primary)] sm:text-4xl">
      Portfolio
    </h1>
  );
  if (waitingForAccount || waitingForCatalog) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
        <TopNav activeRoute="portfolio" />
        <main className="mx-auto max-w-6xl px-4 pb-16 pt-8 sm:px-6">
          {heading}
          {(waitingForCatalog ? catalogFailed : accountLoad === "failed") ? (
            <div className="mt-3 flex items-center gap-3 text-sm">
              <p role="alert">{waitingForCatalog ? CATALOG_ERROR : "Could not load your saved portfolio."}</p>
              <button type="button" onClick={() => {
                if (waitingForCatalog) {
                  void ensureFullCatalog();
                  return;
                }
                setAccountLoad("loading");
                setAccountLoadAttempt((attempt) => attempt + 1);
              }} className="font-semibold text-[var(--amber)] underline">
                Retry
              </button>
            </div>
          ) : (
            <p role="status" className="mt-3 text-sm text-[var(--text-secondary)]">{waitingForCatalog ? "Loading portfolio…" : "Loading your saved portfolio…"}</p>
          )}
        </main>
        <SiteFooter />
      </div>
    );
  }

  const saveControls = sessionUserId ? (
    <>
      <button
        type="button"
        onClick={handleSavePortfolio}
        disabled={!initialLocation || portfolioSaveStatus === "saving"}
        className="btn-pill"
      >
        {portfolioSaveStatus === "saved" ? (
          <>
            <Check className="h-3.5 w-3.5 text-[var(--positive)]" />
            Saved
          </>
        ) : (
          <>
            <Bookmark className="h-3.5 w-3.5" />
            {portfolioSaveStatus === "saving" ? "Saving…" : "Save Portfolio"}
          </>
        )}
      </button>
      {portfolioSaveError && <span role="alert" className="text-xs text-[var(--negative)]">{portfolioSaveError}</span>}
    </>
  ) : holdings.length > 0 ? (
    <button
      type="button"
      onClick={openAuthDialog}
      className="btn-pill"
    >
      <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
      Sign in to save
    </button>
  ) : null;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="portfolio" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-5 sm:px-6">
        {myArena && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-4 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Trophy className="h-4 w-4 text-[var(--amber)]" aria-hidden="true" />
              <span className="font-semibold text-[var(--text-primary)]">
                Your Arena Portfolio: {myArena.title}
              </span>
              <span className="font-ticker text-[var(--text-secondary)]">
                {myArena.handle}
              </span>
            </div>
            <Link
              href={`/arena/${myArena.id}`}
              prefetch={false}
              className="inline-flex items-center gap-1 font-semibold text-[var(--amber)] hover:underline"
            >
              View Leaderboard Entry
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
        )}

        <section className="flex flex-wrap items-center justify-between gap-3 pb-3 pt-1 sm:pt-2">
          <div>
            <div className="mt-1 flex flex-wrap items-center gap-3">
              {heading}
            </div>
          </div>

          {holdings.length === 0 && saveControls && <div className="order-3 flex flex-wrap items-center gap-2 lg:order-2">{saveControls}</div>}
          {holdings.length > 0 && <div className="order-3 flex flex-wrap items-center gap-2 lg:order-2">
            <button
              type="button"
              onClick={copyWeightsLink}
              disabled={!hasAllocation}
              className="btn-pill"
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              Copy weights link
            </button>
            {linkStatus !== "idle" && (
              <span role="status" className="text-xs text-[var(--text-secondary)]">
                {linkStatus === "copied" ? "Link copied" : "Could not copy link"}
              </span>
            )}

            {saveControls}

            <button
              type="button"
              onClick={handleExportPng}
              disabled={!hasAllocation}
              className="btn-pill"
            >
              <Download className="h-3.5 w-3.5" />
              PNG
            </button>

            {sessionUserId && myArena === undefined ? (
              <span role="status" className="self-center text-xs text-[var(--text-secondary)]">
                {arenaReadFailed ? (
                  <>Could not load your Arena entry.{" "}
                    <button type="button" className="text-[var(--amber)] underline" onClick={() => {
                      setArenaReadFailed(false);
                      setArenaReadAttempt((attempt) => attempt + 1);
                    }}>Try again</button>
                  </>
                ) : "Loading Arena entry…"}
              </span>
            ) : <LockPortfolioModal
              variant={usingStarter ? "secondary" : "primary"}
              existing={myArena ?? null}
              positions={[...normalizedWeights]
                .filter(([, weight]) => weight > 0)
                .map(([ticker, weight]) => ({ ticker, weight: weight * 100 }))}
            />}
          </div>}
        </section>

        {/* 4 Weighted Portfolio KPIs */}
        {hasAllocation && <section className="mt-4 grid grid-cols-2 gap-px overflow-hidden rounded-[0.625rem] bg-[var(--border)] shadow-[0_0_0_1px_var(--border)] lg:grid-cols-4">
          <div className="bg-[var(--surface)] px-4 py-3.5 sm:px-5">
            <div className="inline-flex items-center gap-1">
              <span className="eyebrow">{portfolioUpside != null && portfolioUpside < 0 ? "Downside" : "Upside"}</span>
              <MetricHint
                label="Weighted fair value gap"
                description="Average upside or downside relative to published closes, weighted by allocation among holdings with estimates."
                align="left"
              />
            </div>
            <div className={`font-mono-num mt-1 text-2xl font-semibold ${
              portfolioUpside == null || Math.abs(portfolioUpside) < 10
                ? "text-[var(--text-primary)]"
                : portfolioUpside > 0 ? "text-[var(--positive)]" : "text-[var(--negative)]"
            }`}>
              {portfolioUpside != null ? formatPct(portfolioUpside, true) : "N/A"}
            </div>
            <div className="mt-0.5 text-2xs text-[var(--text-muted)]"
              title={`Fair value estimates cover ${formatAllocationPct(officialSummary.coveredWeight * 100)} of portfolio weight; each uses its stated valuation date`}>
              {formatAllocationPct(officialSummary.coveredWeight * 100)} covered
            </div>
          </div>

          <div className="bg-[var(--surface)] px-4 py-3.5 sm:px-5">
            <div className="inline-flex items-center gap-1">
              <span className="eyebrow">True FCF margin</span>
              <MetricHint
                label="Weighted True FCF margin"
                description="Weighted Free Cash Flow minus Stock-Based Compensation as a percentage of revenue."
              />
            </div>
            <div className="font-mono-num mt-1 text-2xl font-semibold text-[var(--text-primary)]">
              {hasAllocation ? formatPct(metrics.wTrueMargin) : "N/A"}
            </div>
            {metrics.cashWeight < 0.995 && (
              <div className="mt-0.5 text-2xs text-[var(--text-muted)]">
                {formatAllocationPct(metrics.cashWeight * 100)} covered
              </div>
            )}
          </div>

          <div className="bg-[var(--surface)] px-4 py-3.5 sm:px-5">
            <div className="inline-flex items-center gap-1">
              <span className="eyebrow">Stock comp %</span>
              <MetricHint
                label="Weighted stock comp %"
                description="Weighted employee stock-based compensation as a % of revenue across your holdings."
              />
            </div>
            <div className="font-mono-num mt-1 text-2xl font-semibold text-[var(--sbc)]">
              {hasAllocation ? formatPct(metrics.wSbcPct) : "N/A"}
            </div>
          </div>

          <div className="bg-[var(--surface)] px-4 py-3.5 sm:px-5">
            <div className="inline-flex items-center gap-1">
              <span className="eyebrow">Share change (4Y)</span>
              <MetricHint
                label="Weighted 4Y Share Count Trend"
                description="Weighted annualized change in diluted shares. Negative means net buyback shrinkage."
                align="right"
              />
            </div>
            <div
              className={`font-mono-num mt-1 text-2xl font-semibold ${
                (metrics.wDilution ?? 0) > 1
                  ? "text-[var(--negative)]"
                  : (metrics.wDilution ?? 0) < -0.5
                    ? "text-[var(--positive)]"
                    : "text-[var(--text-primary)]"
              }`}
            >
              {hasAllocation ? formatPct(metrics.wDilution, true) : "N/A"}
            </div>
          </div>
        </section>}

        {/* Saved Theses Summary Strip */}
        {hasAllocation && thesisSummary.coveredCount > 0 && thesisSummary.weightedIrrPct !== null && (
          <section className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              <div>
                <span className="text-[var(--text-muted)]">Weighted Saved Thesis IRR </span>
                <strong
                  className={`font-mono-num text-sm ${
                    thesisSummary.weightedIrrPct >= 12
                      ? "text-[var(--positive)]"
                      : thesisSummary.weightedIrrPct >= 8
                        ? "text-[var(--amber)]"
                        : "text-[var(--negative)]"
                  }`}
                >
                  {formatPct(thesisSummary.weightedIrrPct, true)}/yr
                </strong>
              </div>
              {thesisSummary.weightedUpsidePct !== null && (
                <div>
                  <span className="text-[var(--text-muted)]">Weighted upside: </span>
                  <strong className="font-mono-num text-[var(--text-primary)]">
                    {formatPct(thesisSummary.weightedUpsidePct, true)}
                  </strong>
                </div>
              )}
            </div>
            <span className="text-2xs text-[var(--text-secondary)]">
              Averages each thesis’s enterprise or equity IRR across {thesisSummary.coveredCount} of {thesisSummary.totalAllocatedCount} holdings ({formatAllocationPct(thesisSummary.coveredWeightPct)} of weight)
            </span>
          </section>
        )}

        {/* Holdings First, Analytics Below: flex-col lets Holdings sit immediately under KPIs */}
        <div className="flex flex-col">
        {/* Reality Check Flags + Sector Exposure */}
        {hasAllocation && <div className="order-3 mt-6 grid grid-cols-1 gap-5 lg:grid-cols-12">
          {hasAllocation && metrics.wImplied != null && (
            <p className="text-xs text-[var(--text-secondary)] lg:col-span-12">
              Priced-in revenue growth of {formatPct(metrics.wImplied)}/yr for ten years across {formatAllocationPct(metrics.growthWeight * 100)} of portfolio weight.
            </p>
          )}
          {warnFlags.length > 0 && <section className="card p-5 lg:col-span-6">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              Watch-outs
            </h2>
            <ul className="mt-2 divide-y divide-[var(--border)]">
              {warnFlags.map((flag, i) => (
                <li
                  key={i}
                  className="flex items-start gap-2.5 py-2.5 text-sm leading-relaxed text-[var(--text-primary)]"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--amber)]" />
                  <span>{flag.text}</span>
                </li>
              ))}
            </ul>
          </section>}

          <section className={`card p-5 ${warnFlags.length > 0 ? "lg:col-span-6" : "lg:col-span-12"}`}>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              Sector concentration
            </h2>
            <div className="mt-3.5 space-y-3">
              {metrics.sectors.map(([sector, pct]) => (
                <div key={sector}>
                  <div className="mb-1 flex items-center justify-between text-xs">
                    <span className="text-[var(--text-secondary)]">{sector}</span>
                    <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                      {formatAllocationPct(pct)}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                    <div
                      className="h-full rounded-full bg-[var(--amber)]"
                      style={{ width: `${Math.min(100, pct)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>}

        {/* Portfolio Stress Test & SBC Attribution */}
        {hasAllocation && (
          <div className="order-2">
            <PortfolioStressPanel
              holdings={holdings}
              normalizedWeights={normalizedWeights}
              savedPresets={savedPresets}
              inputMode={inputMode}
              totalDollars={totalDollars}
            />
          </div>
        )}

        {/* Holdings Allocation Table */}
        <section className="order-1 mt-6">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <div className="relative min-w-0 flex-1 sm:flex-none" onBlur={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) setAddQuery("");
              }}>
                <div className="flex h-8 focus-within:ring-2 focus-within:ring-[var(--amber-border)] items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5">
                  <Plus className="h-3.5 w-3.5 text-[var(--amber)]" />
                  <input
                    type="text"
                    ref={tickerInput}
                    aria-describedby={suggestions.length ? "active-holding" : undefined}
                    value={addQuery}
                    onFocus={() => {
                      void ensureFullCatalog();
                    }}
                    onChange={(e) => {
                      void ensureFullCatalog();
                      setAddQuery(e.target.value);
                      setHighlight(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                      if (e.key === "Escape") setAddQuery("");
                      if (e.key === "Enter" && !catalogLoadedRef.current && addQuery.trim() && !byTicker.has(addQuery.trim().toUpperCase())) {
                        e.preventDefault();
                        const query = addQuery.trim();
                        void ensureFullCatalog().then((fullMap) => {
                          if (!fullMap) {
                            setHoldingsMessage(`${CATALOG_ERROR} Try searching again.`);
                            return;
                          }
                          const fullSearch = createCompanySearch([...fullMap.values()], { includeSector: false });
                          const match = fullSearch(query, 10).find((c) => !activeTickers.includes(c.ticker));
                          if (match) addToPortfolio(match.ticker);
                        });
                        return;
                      }
                      if (!suggestions.length) return;
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const delta = e.key === "ArrowDown" ? 1 : -1;
                        setHighlight((highlight + delta + suggestions.length) % suggestions.length);
                      } else if (e.key === "Enter" && suggestions[highlight]) {
                        e.preventDefault();
                        addToPortfolio(suggestions[highlight].ticker);
                      }
                    }}
                    placeholder="Add ticker…"
                    aria-label="Add ticker to portfolio"
                    className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none sm:w-36"
                  />
                </div>

                {addQuery.trim() && !suggestions.length && (
                  <p role="status" className="absolute top-full z-20 mt-1 w-64 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 text-xs shadow-lg">
                    {duplicate ? `${addQuery.trim().toUpperCase()} is already in this portfolio.` : "No match. Try a ticker or company name."}
                  </p>
                )}
                {suggestions.length > 0 && (
                  <ul aria-label="Matching companies" className="absolute left-0 top-full z-20 mt-1 w-64 rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] p-1 shadow-xl">
                    {suggestions.map((s, index) => (
                      <li key={s.ticker}>
                        <button
                          type="button"
                          id={index === highlight ? "active-holding" : undefined}
                          onMouseEnter={() => setHighlight(index)}
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => addToPortfolio(s.ticker)}
                          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs cursor-pointer ${index === highlight ? "bg-[var(--amber-soft)]" : ""}`}
                        >
                          <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                            {s.ticker}
                          </span>
                          <span className="truncate text-[var(--text-secondary)]">
                            {s.name}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <button
                type="button"
                aria-controls="portfolio-import"
                aria-expanded={importOpen}
                onClick={() => importOpen ? setImportOpen(false) : openImport()}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                  usingStarter && !importOpen ? "border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)] hover:bg-[var(--cta-bg-hover)]" : importOpen
                    ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                Import
              </button>

              <input
                ref={csvInputRef}
                type="file"
                accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
                onChange={handleCsvUpload}
                className="hidden"
                aria-label="Import brokerage CSV"
              />
              <span className="text-xs text-[var(--text-secondary)]">
                {inputMode === "dollars" ? (
                  <span>
                    Total:{" "}
                    <strong className="font-mono-num text-[var(--text-primary)]">
                      ${totalDollars.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(totalDollars) ? 0 : 2, maximumFractionDigits: 2 })}
                    </strong>
                  </span>
                ) : null}
              </span>
            </div>

            <div className="segmented">
              <button
                type="button"
                aria-pressed={inputMode === "weight"}
                onClick={() => switchAllocationMode("weight")}
                className="inline-flex items-center gap-1"
              >
                <Percent className="h-3 w-3" />
                Weights
              </button>
              <button
                type="button"
                aria-pressed={inputMode === "dollars"}
                onClick={() => switchAllocationMode("dollars")}
                className="inline-flex items-center gap-1"
              >
                <DollarSign className="h-3 w-3" />
                Dollar Value
              </button>
            </div>
          </div>

          {holdingsMessage && (
            <div
              role="status"
              className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-2 text-xs text-[var(--text-primary)]"
            >
              <span>{holdingsMessage}</span>
              <button
                type="button"
                onClick={() => setHoldingsMessage(null)}
                aria-label="Dismiss holdings message"
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {importOpen && (
            <form
              id="portfolio-import"
              onSubmit={applyQuickPaste}
              className="mb-3 flex flex-col gap-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] p-3.5 sm:flex-row sm:items-center"
            >
              <textarea
                rows={2}
                ref={pasteField}
                value={pasteInput}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                onChange={(e) => {
                  importAttempt.current++;
                  setPasteInput(e.target.value);
                  setHoldingsMessage(null);
                }}
                placeholder="Paste tickers and optional weights, e.g. NVDA 40%, MSFT 60%"
                aria-label="Quick paste portfolio tickers"
                className="min-h-16 flex-1 rounded-lg py-2 border border-[var(--border)] bg-[var(--surface)] px-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--amber-border)] focus:outline-none"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => csvInputRef.current?.click()}
                  className="btn-pill"
                >
                  Choose CSV
                </button>
                <button
                  type="submit"
                  disabled={!pasteInput.trim()}
                  className="h-9 disabled:opacity-50 shrink-0 rounded-lg bg-[var(--cta-bg)] px-4 text-xs font-semibold text-[var(--cta-fg)] transition-colors hover:bg-[var(--cta-bg-hover)] cursor-pointer"
                >
                  Apply Portfolio
                </button>
              </div>
            </form>
          )}

          {holdings.length === 0 ? (
            <div className="card p-8 text-center">
              <h2 className="text-base font-semibold">Build your portfolio</h2>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">Search for a company or import your holdings.</p>
            </div>
          ) : <div
            tabIndex={0}
            role="region"
            aria-label="Portfolio holdings breakdown"
            className="amber-table-wrapper"
          >
            <table className="amber-table [&_th]:!px-2.5 [&_td]:!px-2.5">
              <thead>
                <tr>
                  <th scope="col">Holding</th>
                  <th scope="col">
                    {inputMode === "dollars" ? "Allocation ($)" : "Weight"}
                  </th>
                  <th scope="col">True FCF %</th>
                  <th scope="col">SBC / Rev</th>
                  <th scope="col">Dilution (4Y)</th>
                  <th scope="col">Implied 10Y</th>
                  <th scope="col">Upside</th>
                  <th scope="col">Thesis</th>
                  <th scope="col" className="w-8">
                    <span className="sr-only">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {holdings.map((h) => {
                  const pct = (normalizedWeights.get(h.ticker) ?? 0) * 100;
                  const thesis = thesisSummary.byTicker[h.ticker];
                  const drift = thesisSummary.driftByTicker[h.ticker];
                  return (
                    <tr key={h.ticker}>
                      <th scope="row">
                        <Link
                          href={`/t/${h.ticker}`}
                          prefetch={false}
                          className="inline-flex items-center gap-2 hover:text-[var(--amber)]"
                        >
                          <span className="font-ticker w-12 font-semibold text-[var(--text-primary)]">
                            {h.ticker}
                          </span>
                          <span className="max-w-[130px] truncate font-medium text-[var(--text-primary)]">
                            {h.name}
                          </span>
                        </Link>
                      </th>
                      <td
                        data-label={inputMode === "dollars" ? "Allocation ($)" : "Weight"}
                        className="font-mono-num"
                      >
                        {inputMode === "dollars" ? (
                          <div className="inline-flex items-center gap-2">
                            <span className="text-[var(--text-muted)]">$</span>
                            <input
                              type="number"
                              min={0}
                              step={1000}
                              value={dollars[h.ticker] ?? 10000}
                              onChange={(e) => {
                                markPortfolioEdited();
                                setDollars((prev) => ({
                                  ...prev,
                                  [h.ticker]: Math.max(
                                    0,
                                    Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : 0
                                  ),
                                }));
                              }}
                              aria-label={`${h.ticker} dollar allocation`}
                              className="h-7 w-24 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 text-right text-xs text-[var(--text-primary)] focus:border-[var(--amber-border)] focus:outline-none"
                            />
                            <span className="w-9 text-right text-2xs text-[var(--text-muted)]">
                              {formatAllocationPct(pct)}
                            </span>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-2">
                            <input
                              type="range"
                              min={0}
                              max={Math.max(100, weights[h.ticker] ?? 10)}
                              step="any"
                              value={weights[h.ticker] ?? 10}
                              style={rangeProgressStyle(weights[h.ticker] ?? 10, 0, Math.max(100, weights[h.ticker] ?? 10))}
                              onChange={(e) => {
                                markPortfolioEdited();
                                setWeights((prev) => ({
                                  ...prev,
                                  [h.ticker]: e.target.valueAsNumber,
                                }));
                              }}
                              aria-label={`${h.ticker} relative weight`}
                              className="amber-range w-20"
                            />
                            <span className="w-10 text-right">{formatAllocationPct(pct)}</span>
                          </div>
                        )}
                      </td>
                      <td data-label="True FCF Margin" className="font-mono-num">
                        {formatPct(h.scenarioBasis.equityLensOnly ? null : h.trueFcfMargin)}
                      </td>
                      <td
                        data-label="SBC / Rev"
                        className="font-mono-num text-[var(--sbc)]"
                      >
                        {formatPct(h.sbcPctRevenue)}
                      </td>
                      <td data-label="Dilution (4Y)" className="font-mono-num">
                        {formatPct(h.netDilutionCagr, true)}
                      </td>
                      <td
                        data-label="Implied 10Y"
                        className="font-mono-num font-semibold"
                      >
                        {formatPct(h.impliedCagr)}
                      </td>
                      <td data-label="Upside" className="font-mono-num"
                        title={h.officialValuation?.status === "valued" ? `${formatSharePrice(h.officialValuation.fairValue)} fair value, valued ${h.officialValuation.valuationDate}` : undefined}>
                        {h.officialValuation?.status === "valued" ? (
                          <div className="inline-flex flex-col items-end">
                            <UpsidePill pct={h.officialValuation.comparison.upside * 100} />
                            {h.officialValuation.comparison.upside > -1 && (
                              <span className="mt-0.5 text-2xs font-normal text-[var(--text-secondary)]">
                                {formatPct(impliedFiveYearIrrPct(h.officialValuation.comparison.upside))}/yr IRR
                              </span>
                            )}
                          </div>
                        ) : (
                          <span title={h.officialValuation?.reason ?? "Estimate unavailable"}>Unavailable</span>
                        )}
                      </td>
                      <td data-label="Saved Thesis" data-row-action={thesis ? undefined : "thesis"} className="font-mono-num">
                        {thesis ? (
                          <div className="inline-flex flex-col items-end gap-0.5">
                            <Link
                              href={`/t/${h.ticker}?tab=dcf&model=scenario`}
                              prefetch={false}
                              rel="nofollow"
                              title={[drift?.summary, thesis.thesisNote ?? `${thesis.lens.toUpperCase()} thesis - Fair value ${formatSharePrice(thesis.fairValueToday)}`].filter(Boolean).join(" - ")}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 text-2xs font-semibold hover:border-[var(--amber-border)]"
                            >
                              <span
                                className={
                                  thesis.irrPct >= 12
                                    ? "text-[var(--positive)]"
                                    : thesis.irrPct >= 8
                                      ? "text-[var(--amber)]"
                                      : "text-[var(--negative)]"
                                }
                              >
                                {formatPct(thesis.irrPct, true)} {scenarioIrrLabel(thesis.lens)}
                              </span>
                              <span className="text-2xs uppercase text-[var(--text-muted)]">
                                {thesis.lens}
                              </span>
                            </Link>
                            {drift && drift.status !== "on_track" && (
                              <span
                                title={drift.summary}
                                className={`text-2xs font-medium ${
                                  drift.status === "trailing"
                                    ? "text-[var(--negative)]"
                                    : "text-[var(--positive)]"
                                }`}
                              >
                                {drift.status === "trailing" ? "Trailing thesis" : "Ahead of thesis"}
                              </span>
                            )}
                          </div>
                        ) : (
                          <Link
                            href={`/t/${h.ticker}?tab=dcf&model=scenario`}
                            prefetch={false}
                            rel="nofollow"
                            className="text-2xs font-medium text-[var(--text-muted)] hover:text-[var(--amber)]"
                          >
                            + Thesis
                          </Link>
                        )}
                      </td>
                      <td data-label="Remove" data-row-action="remove">
                        <button
                          type="button"
                          onClick={() => removeFromPortfolio(h.ticker)}
                          aria-label={`Remove ${h.ticker}`}
                          title={`Remove ${h.ticker}`}
                          className="text-[var(--text-muted)] hover:text-[var(--negative)] cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>}
        </section>
        </div>
        {/* Holdings Radar: Live SEC Filing Diffs, 8-Ks & Insider Buys for Portfolio Positions */}
        {(holdingSignals.failed || holdingSignals.diffs.length > 0 || holdingSignals.insiderBuys.length > 0) && (
          <section className="mt-8 card p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Holdings radar
                </h2>
              </div>
              <Link
                prefetch={false}
                href="/feed"
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--amber)] hover:underline"
              >
                Full signal feed
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>

            {holdingSignals.failed && (
              <p role="alert" className="mt-4 text-sm text-[var(--text-secondary)]">
                Could not load signals for these holdings.{" "}
                <button type="button" className="text-[var(--amber)] underline" onClick={() => {
                  setSignalsState({ key: "", diffs: [], insiderBuys: [] });
                  setSignalAttempt(attempt => attempt + 1);
                }}>Retry holdings radar</button>
              </p>
            )}
            <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
              {holdingSignals.diffs.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-2xs font-semibold text-[var(--text-muted)]">
                    <FileDiff className="h-3.5 w-3.5 text-[var(--amber)]" />
                    Filing diffs and 8-K events
                  </div>
                  <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--bg)]">
                    {holdingSignals.diffs.slice(0, 5).map((d) => (
                      <Link
                        key={d.id}
                        href={`/filings/${encodeURIComponent(d.id)}`}
                        prefetch={false}
                        className="block px-3.5 py-2.5 transition-colors hover:bg-[var(--surface-subtle)]"
                      >
                        <div className="flex items-center justify-between gap-2 text-2xs">
                          <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                            {d.ticker}, {d.filingType}
                          </span>
                          <span className="font-mono-num text-[var(--text-muted)]">
                            <ShortDate iso={d.filingDate} />
                          </span>
                        </div>
                        <div className="mt-1 text-xs font-medium text-[var(--text-primary)] line-clamp-1" title={d.summary}>
                          {withoutTrailingDate(d.headline)}
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {holdingSignals.insiderBuys.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-2xs font-semibold text-[var(--text-muted)]">
                    <UserCheck className="h-3.5 w-3.5 text-[var(--positive)]" />
                    Open-market insider buys (Form 4)
                  </div>
                  <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--bg)]">
                    {holdingSignals.insiderBuys.slice(0, 5).map((b) => (
                      <Link
                        key={b.id}
                        href={`/t/${b.ticker}?tab=insiders`}
                        prefetch={false}
                        rel="nofollow"
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-[var(--surface-subtle)]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-xs">
                            <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                              {b.ticker}
                            </span>
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {formatInsiderName(b.insiderName)}
                            </span>
                          </div>
                          <div className="truncate text-2xs text-[var(--text-muted)]">
                            {formatInsiderTitle(b.insiderTitle)} on <ShortDate iso={b.filingDate} />
                          </div>
                        </div>
                        <span className="font-mono-num shrink-0 text-xs font-semibold text-[var(--positive)]">
                          {b.totalValue >= 1
                            ? `${formatSharePrice(b.totalValue)}M`
                            : `$${Math.round(b.totalValue * 1000)}K`}
                        </span>
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        <SiteFooter />
      </main>
    </div>
  );
}
