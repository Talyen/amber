"use client";

import { shortDate, withoutTrailingDate } from "@/lib/display-date";
import Link from "next/link";
import { isQuotePageHeadline } from "@/lib/headline-quality";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  FileDiff,
  Radar,
  Star,
  UserCheck,
  X,
} from "lucide-react";
import type {
  MarketFilingDiffItem,
  MarketInsiderFeedItem,
} from "@/data/repository";
import type {
  HeadlineItem,
  TrendingTickerItem,
} from "@/app/api/watchlist-news/route";
import { isBoilerplateEightK, selectFeaturedSignals } from "@/lib/featured-signals";
import { useWatchlist } from "@/lib/watchlist";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { RssFeedBanner } from "@/components/RssFeedBanner";
import { UpcomingFilingsPanel } from "@/components/UpcomingFilingsPanel";
import { CROSS_FILING_THEMES } from "@/lib/filing-themes";
import { computeUpcomingFilings } from "@/lib/filing-calendar";
import { formatCurrencyCompact, formatPct, type PeriodicFilingType } from "@/lib/finance";
import { formatInsiderName, formatInsiderTitle } from "@/lib/insider-format";

export interface FeedCompanyEntry {
  ticker: string;
  name: string;
  sector: string;
  marketCap: number;
  lastFilingDate: string;
  lastFilingType?: PeriodicFilingType;
  trueFcf: number | null;
  trueFcfMargin: number | null;
  sbcPctRevenue: number;
  impliedCagr: number | null;
}

interface SignalFeedProps {
  entries: FeedCompanyEntry[];
  insiders: MarketInsiderFeedItem[];
  diffs?: MarketFilingDiffItem[];
  initialTrending?: TrendingTickerItem[];
  initialHeadlines?: HeadlineItem[];
  initialHeadlinesFetchedAt?: number;
  /** Server render time. Hydration reuses it so cached HTML and the first client render agree. */
  renderedAt: number;
}

const MARKET_NEWS_REFRESH_MS = 4 * 60 * 60 * 1000;
const NEWS_CLIENT_CACHE_MS = 15 * 60 * 1000;
const newsClientCache = new Map<
  string,
  { items: HeadlineItem[]; trending?: TrendingTickerItem[]; fetchedAt: number }
>();

type FeedScope = "watchlist" | "market";
type FeedFilter =
  | "all"
  | "diffs"
  | "upcoming"
  | "headlines"
  | "filings"
  | "insider-buys"
  | "insider-sells";

const QUICK_STAR_TICKERS = ["NVDA", "MSFT", "AAPL", "AMZN", "META", "COST"];

const STARTER_PACKS: Array<{ id: string; label: string; tickers: string[] }> = [
  { id: "mag7", label: "Mag 7", tickers: ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA"] },
  { id: "ai-semis", label: "AI & Semis", tickers: ["NVDA", "AMD", "AVGO", "TSM", "ASML", "ANET"] },
  { id: "cloud", label: "Cloud & Cyber", tickers: ["CRWD", "PANW", "DDOG", "SNOW", "NET", "NOW"] },
  { id: "compounders", label: "Quality Compounders", tickers: ["COST", "V", "MA", "SPGI", "FICO", "CTAS"] },
];

function cleanEntity(str: string): string {
  const decoded = str
    .replace(/&amp;/gi, "&")
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\/+$/g, "")
    .trim();
  if (!decoded || decoded === "Dir") return "Director";
  if (decoded === "10%") return "10% Owner";
  if (decoded === "Pres") return "President";
  if (
    decoded.length >= 4 &&
    decoded === decoded.toUpperCase() &&
    /[A-Z]/.test(decoded) &&
    !/^(CEO|CFO|COO|CTO|EVP|SVP|VP)$/.test(decoded)
  ) {
    return decoded
      .toLowerCase()
      .replace(/\b([a-z])/g, (m) => m.toUpperCase())
      .replace(
        /\b(Ceo|Cfo|Coo|Cto|Evp|Svp|Vp|Iii|Ii)\b/g,
        (m) => m.toUpperCase()
      );
  }
  return decoded;
}

const subscribeToHydration = () => () => {};

function formatRelativeTime(pubDate: string, now = Date.now()): string {
  const ms = Date.parse(pubDate);
  if (!Number.isFinite(ms)) return "Date unavailable";
  const diffMin = Math.max(1, Math.round((now - ms) / 60000));
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.round(diffHr / 24);
  if (diffDays <= 7) return `${diffDays}d ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

function formatEditionDate(nowMs: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone,
  }).format(new Date(nowMs));
}

export function SignalFeed({
  entries,
  insiders,
  diffs = [],
  initialTrending = [],
  initialHeadlines = [],
  initialHeadlinesFetchedAt,
  renderedAt,
}: SignalFeedProps) {
  const watchlist = useWatchlist();
  const [scope, setScope] = useState<FeedScope | null>(null);
  const [filter, setFilter] = useState<FeedFilter>("all");
  const [selectedTicker, setSelectedTicker] = useState<string | null>(null);
  const [selectedTheme, setSelectedTheme] = useState<string | null>(null);
  const [highSignalOnly, setHighSignalOnly] = useState(true);
  const [showAllDiffs, setShowAllDiffs] = useState(false);
  const [news, setNews] = useState<{ url: string; items: HeadlineItem[]; failed?: boolean; stale?: boolean } | null>(() =>
    initialHeadlines.length > 0
      ? {
          url: "/api/watchlist-news",
          items: initialHeadlines,
          stale:
            typeof initialHeadlinesFetchedAt === "number" &&
            Date.now() - initialHeadlinesFetchedAt > MARKET_NEWS_REFRESH_MS,
        }
      : null
  );
  const [trending, setTrending] = useState<TrendingTickerItem[]>(initialTrending);
  const [showAllHeadlines, setShowAllHeadlines] = useState(false);
  const hydrated = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [openedAt] = useState(() => Date.now());
  const nowMs = hydrated ? openedAt : renderedAt;
  const headlineNow = hydrated ? undefined : renderedAt;
  const today = useMemo(() => new Date(nowMs), [nowMs]);
  const hasWatchlist = watchlist.tickers.length > 0;
  const watchlistOnly = scope === "watchlist" || (scope === null && hasWatchlist);

  function selectTicker(ticker: string | null) {
    setSelectedTheme(null);
    setSelectedTicker(ticker);
  }

  function selectScope(next: FeedScope) {
    selectTicker(null);
    setScope(next);
  }

  const entryByTicker = useMemo(
    () => new Map(entries.map((e) => [e.ticker, e])),
    [entries]
  );

  const newsQueryUrl = useMemo(() => {
    if (!watchlist.ready) return null;
    if (selectedTicker) {
      return `/api/watchlist-news?tickers=${encodeURIComponent(selectedTicker)}`;
    }
    if (watchlistOnly) {
      if (watchlist.tickers.length === 0) return null;
      return `/api/watchlist-news?tickers=${encodeURIComponent(
        [...watchlist.tickers.slice(0, 14)].sort().join(",")
      )}`;
    }
    return `/api/watchlist-news`;
  }, [watchlist.ready, selectedTicker, watchlistOnly, watchlist.tickers]);

  const headlines = (
    news?.url === newsQueryUrl
      ? news.items
      : newsQueryUrl === null && !watchlistOnly && !selectedTicker
        ? initialHeadlines
        : []
  ).filter((item) => !isQuotePageHeadline(item.title));
  const loadingNews =
    newsQueryUrl !== null &&
    news?.url !== newsQueryUrl;

  useEffect(() => {
    if (!newsQueryUrl) return;
    if (news?.url === newsQueryUrl && !news.stale) return;
    const cached = newsClientCache.get(newsQueryUrl);
    if (cached && Date.now() - cached.fetchedAt < NEWS_CLIENT_CACHE_MS) {
      queueMicrotask(() => {
        setNews({ url: newsQueryUrl, items: cached.items });
        if (cached.trending && cached.trending.length > 0) {
          setTrending(cached.trending);
        }
      });
      return;
    }
    const isBackgroundRefresh = news?.url === newsQueryUrl && Boolean(news.stale);
    const controller = new AbortController();
    fetch(newsQueryUrl, { signal: controller.signal })
      .then(res => {
        if (!res.ok) throw new Error("Could not load market headlines.");
        return res.json();
      })
      .then(
        (
          data: {
            items?: HeadlineItem[];
            trending?: TrendingTickerItem[];
          } | null
        ) => {
          if (controller.signal.aborted) return;
          if (!Array.isArray(data?.items)) throw new Error("Invalid market headlines.");
          const nextTrending = Array.isArray(data?.trending) && data.trending.length > 0 ? data.trending : undefined;
          newsClientCache.set(newsQueryUrl, {
            items: data.items,
            trending: nextTrending,
            fetchedAt: Date.now(),
          });
          setNews({ url: newsQueryUrl, items: data.items });
          if (nextTrending) {
            setTrending(nextTrending);
          }
        }
      )
      .catch(() => {
        if (controller.signal.aborted) return;
        if (isBackgroundRefresh) {
          setNews(prev => (prev && prev.url === newsQueryUrl ? { ...prev, stale: false } : prev));
        } else {
          setNews({ url: newsQueryUrl, items: [], failed: true });
        }
      });
    return () => {
      controller.abort();
    };
  }, [newsQueryUrl, news?.url, news?.stale]);

  const projectedFilings = useMemo(() => {
    const base = selectedTicker
      ? entries.filter((e) => e.ticker === selectedTicker)
      : watchlistOnly
        ? entries.filter((e) => watchlist.has(e.ticker))
        : entries;

    return computeUpcomingFilings(base, nowMs, 75);
  }, [entries, watchlist, watchlistOnly, selectedTicker, nowMs]);

  const recentFilings = useMemo(
    () =>
      entries
        .filter(
          (e) =>
            e.lastFilingDate &&
            (!selectedTicker || e.ticker === selectedTicker) &&
            (!watchlistOnly || watchlist.has(e.ticker))
        )
        .sort((a, b) => b.lastFilingDate.localeCompare(a.lastFilingDate))
        .slice(0, 24),
    [entries, watchlistOnly, watchlist, selectedTicker]
  );

  const scopedInsiders = useMemo(() => {
    return insiders.filter(
      (i) =>
        (!selectedTicker || i.ticker === selectedTicker) &&
        (!watchlistOnly || watchlist.has(i.ticker))
    );
  }, [insiders, watchlistOnly, watchlist, selectedTicker]);

  const { buys, sells, mixed } = useMemo(() => {
    const buys = scopedInsiders.filter(trade => trade.transactionType === "Buy");
    const sells = scopedInsiders.filter(trade => trade.transactionType === "Sell");
    const mixed = [...buys.slice(0, 10), ...sells.slice(0, 10)]
      .sort((a, b) => b.filingDate.localeCompare(a.filingDate));
    return { buys, sells, mixed };
  }, [scopedInsiders]);
  const buyCount = buys.length;
  const sellCount = sells.length;
  const visibleInsiders = filter === "insider-buys" ? buys : filter === "insider-sells" ? sells : mixed;

  const scopedDiffs = useMemo(() => {
    return diffs.filter(
      (d) =>
        (!selectedTicker || d.ticker === selectedTicker) &&
        (!watchlistOnly || watchlist.has(d.ticker))
    );
  }, [diffs, watchlistOnly, watchlist, selectedTicker]);

  const trendingSyms = useMemo(() => trending.map((t) => t.ticker), [trending]);

  const { featuredDiffs: briefDiffs, featuredInsiderBuy: briefInsiderBuy } =
    useMemo(
      () =>
        selectFeaturedSignals({
          diffs: scopedDiffs,
          insiders: scopedInsiders,
          entries,
          trendingTickers: trendingSyms,
          now: today,
        }),
      [scopedDiffs, scopedInsiders, entries, trendingSyms, today]
    );

  const filingsByTheme = useMemo(() => {
    const groups = CROSS_FILING_THEMES.map(theme => ({
      theme, filings: [] as MarketFilingDiffItem[], tickers: new Set<string>(),
    }));
    for (const diff of scopedDiffs) {
      const text = `${withoutTrailingDate(diff.headline)} ${diff.summary} ${diff.currentExcerpt} ${diff.category}`;
      for (const group of groups) {
        if (group.theme.pattern.test(text)) {
          group.filings.push(diff);
          group.tickers.add(diff.ticker);
        }
      }
    }
    return new Map(groups.map(group => [group.theme.id, group]));
  }, [scopedDiffs]);
  const matchingDiffs = selectedTheme ? filingsByTheme.get(selectedTheme)?.filings ?? scopedDiffs : scopedDiffs;
  const visibleDiffs = showAllDiffs ? matchingDiffs : matchingDiffs.slice(0, 6);

  // Newspaper hierarchy: 1 Hero Lead + 2 Secondary Stories + 2-column Wire
  const heroStory = headlines[0] ?? null;
  const secondaryStories = headlines.slice(1, 3);
  const wirePool = showAllHeadlines
    ? headlines.slice(3)
    : headlines.slice(3, 13);
  const wireMid = Math.ceil(wirePool.length / 2);
  const wireLeft = wirePool.slice(0, wireMid);
  const wireRight = wirePool.slice(wireMid);

  const heroPrimaryTicker = heroStory?.tickers?.[0];
  const heroCompany = heroPrimaryTicker
    ? entryByTicker.get(heroPrimaryTicker) ?? null
    : null;

  const nextFilingWindows = projectedFilings.slice(0, 6);
  const upcomingFilings = projectedFilings.filter((item) => item.daysUntil <= 30);

  const highSignalDiffs = useMemo(() => {
    const high = scopedDiffs.filter((d) => d.materiality === "High" && !isBoilerplateEightK(d));
    const pool = highSignalOnly && high.length > 0 ? high : scopedDiffs;
    const seenIds = new Set(briefDiffs.map((d) => d.id));
    return [...briefDiffs, ...pool.filter((d) => !seenIds.has(d.id))].slice(0, 8);
  }, [briefDiffs, scopedDiffs, highSignalOnly]);

  const isCompactAllView = filter === "all";
  const showFrontPage = filter === "headlines";
  const showWire = filter === "headlines" && wirePool.length > 0;
  const showDiffs = filter === "diffs";
  const showFilings = filter === "filings";
  const showUpcoming = filter === "upcoming";
  const showInsiders = filter === "insider-buys" || filter === "insider-sells";

  const isEmptyWatchlist = watchlistOnly && watchlist.tickers.length === 0;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="feed" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-5 sm:px-6">
        <header className="pb-3 pt-1 sm:pt-2">
          <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
            <div>
              <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] text-[var(--text-primary)] sm:text-4xl">
                Feed
              </h1>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">{formatEditionDate(nowMs, hydrated ? undefined : "UTC")}</p>
            </div>

            {!isEmptyWatchlist && (
              <div className="segmented shrink-0 self-start sm:self-auto">
                <button
                  type="button"
                  aria-pressed={!watchlistOnly}
                  onClick={() => selectScope("market")}
                >
                  All market
                </button>
                <button
                  type="button"
                  aria-pressed={watchlistOnly}
                  onClick={() => selectScope("watchlist")}
                >
                  My watchlist
                  {watchlist.tickers.length > 0 && (
                    <span className="font-mono-num ml-1 opacity-60">
                      {watchlist.tickers.length}
                    </span>
                  )}
                </button>
              </div>
            )}
          </div>

          {/* Slim Inline Trending Ticker Strip */}
          {!watchlistOnly && trending.length > 0 && (
            <div className="mt-3 flex items-center gap-x-1 gap-y-1.5 overflow-x-auto whitespace-nowrap sm:flex-wrap">
              <span className="eyebrow mr-1.5">
                Trending
              </span>
              {trending.map((item) => {
                const active = selectedTicker === item.ticker;
                return (
                  <button
                    key={item.ticker}
                    type="button"
                    onClick={() => selectTicker(active ? null : item.ticker)}
                    title={item.name}
                    className={`font-ticker inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-semibold transition-colors cursor-pointer ${
                      active
                        ? "bg-[var(--amber-soft)] text-[var(--amber)] ring-1 ring-inset ring-[var(--amber-border)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span>{item.ticker}</span>
                    {active && <X className="h-3 w-3 opacity-80" />}
                  </button>
                );
              })}
              {selectedTicker && (
                <Link
                  href={`/t/${selectedTicker}`}
                  prefetch={false}
                  className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-[var(--amber)] hover:underline"
                >
                  Open {selectedTicker} analysis
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              )}
            </div>
          )}
        </header>

        {/* Empty Watchlist Quick-Start */}
        {isEmptyWatchlist ? (
          <section className="mt-6 card p-8 text-center">
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              Build your morning briefing
            </h2>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              Follow a starter pack or individual companies to personalize headlines, SEC filings, and Form 4 trades.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {STARTER_PACKS.map((pack) => (
                <button
                  key={pack.id}
                  type="button"
                  disabled={!watchlist.canEdit}
                  onClick={() => {
                    for (const t of pack.tickers) {
                      if (!watchlist.has(t)) watchlist.toggle(t);
                    }
                  }}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 text-xs font-semibold text-[var(--amber)] transition-opacity hover:opacity-90 cursor-pointer disabled:cursor-wait"
                >
                  <Star className="h-3.5 w-3.5" />
                  Follow {pack.label}
                </button>
              ))}
            </div>
            <div className="mt-3 flex flex-wrap justify-center gap-1.5">
              {QUICK_STAR_TICKERS.map((t) => (
                <button
                  key={t}
                  type="button"
                  disabled={!watchlist.canEdit}
                  onClick={() => watchlist.toggle(t)}
                  className="font-mono-num inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--amber)] cursor-pointer disabled:cursor-wait"
                >
                  <Star className="h-3 w-3 text-[var(--amber)]" />
                  {t}
                </button>
              ))}
            </div>
            <div className="mt-4">
              <button
                type="button"
                onClick={() => selectScope("market")}
                className="text-xs font-medium text-[var(--amber)] hover:underline cursor-pointer"
              >
                Or read the All Market edition
              </button>
            </div>
          </section>
        ) : (
          <>
            {/* Section Filter Bar - immediately accessible under masthead */}
            <nav
              aria-label="Feed sections"
              className="mt-2 flex items-center gap-1.5 overflow-x-auto pb-1 sm:flex-wrap"
            >
              {(
                [
                  { id: "all", label: "All" },
                  {
                    id: "diffs",
                    label:
                      scopedDiffs.length > 0
                        ? `Filings & 8-Ks (${scopedDiffs.length})`
                        : "Filings & 8-Ks",
                  },
                  {
                    id: "upcoming",
                    label:
                      upcomingFilings.length > 0
                        ? `Upcoming (${upcomingFilings.length})`
                        : "Upcoming",
                  },
                  {
                    id: "insider-buys",
                    label:
                      buyCount > 0
                        ? `Insider buys (${buyCount})`
                        : "Insider buys",
                  },
                  {
                    id: "insider-sells",
                    label:
                      sellCount > 0
                        ? `Insider sales (${sellCount})`
                        : "Insider sales",
                  },
                  {
                    id: "headlines",
                    label:
                      headlines.length > 0
                        ? `Market wire (${headlines.length})`
                        : "Market wire",
                  },
                  { id: "filings", label: "Filing dates" },
                ] as const
              ).map((tab) => {
                const active = filter === tab.id;
                return (
                  <button
                    key={tab.id}
                    aria-pressed={active}
                    type="button"
                    onClick={() => {
                      setSelectedTheme(null);
                      setFilter(tab.id);
                    }}
                    className={`shrink-0 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]"
                        : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}

              {selectedTicker && (
                <button
                  type="button"
                  onClick={() => selectTicker(null)}
                  className="ml-1 inline-flex items-center gap-1 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-2.5 py-1.5 text-xs font-semibold text-[var(--amber)] cursor-pointer"
                >
                  Filtered: {selectedTicker}
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </nav>

            {/* Upcoming Filings Catalyst Strip (compact in Watchlist All view, full table in Upcoming tab) */}
            {showUpcoming ? (
              <UpcomingFilingsPanel
                items={upcomingFilings}
                watchlistOnly={watchlistOnly}
              />
            ) : (
              filter === "all" &&
              watchlistOnly &&
              upcomingFilings.length > 0 && (
                <UpcomingFilingsPanel
                  items={upcomingFilings}
                  watchlistOnly={watchlistOnly}
                  compact
                  onViewAll={() => setFilter("upcoming")}
                />
              )
            )}

            {/* COMPACT HIGH-SIGNAL ALL VIEW: 2-Column Executive Intelligence Dashboard */}
            {isCompactAllView && (
              <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
                {/* Primary Signal Stream: Amber's SEC Filing Diffs & Form 4 Insiders */}
                <div className="space-y-6 lg:col-span-8">
                  <section aria-labelledby="feed-top-signals-heading" className="card overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)]/50 px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <h2 id="feed-top-signals-heading" className="eyebrow text-[var(--text-primary)]">
                          Top SEC signals
                        </h2>
                        <span className="font-ticker text-2xs text-[var(--text-muted)]">
                          {scopedDiffs.length}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="segmented">
                          <button
                            type="button"
                            aria-pressed={highSignalOnly}
                            onClick={() => setHighSignalOnly(true)}
                          >
                            High signal
                          </button>
                          <button
                            type="button"
                            aria-pressed={!highSignalOnly}
                            onClick={() => setHighSignalOnly(false)}
                          >
                            All
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={() => setFilter("diffs")}
                          className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--amber)] hover:underline cursor-pointer"
                        >
                          All diffs
                          <ArrowRight className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    {highSignalDiffs.length === 0 && !briefInsiderBuy ? (
                      <p className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                        No recent SEC filing changes or insider buys in this view.
                      </p>
                    ) : (
                      <div className="divide-y divide-[var(--border)]">
                        {briefInsiderBuy && (
                          <Link
                            href={`/t/${briefInsiderBuy.ticker}?tab=insiders`}
                            prefetch={false}
                            rel="nofollow"
                            className="group grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5 sm:flex sm:justify-between border-l-2 border-l-[var(--positive)] px-4 py-3 transition-colors hover:bg-[var(--surface-subtle)]/60"
                          >
                            <div className="contents sm:flex sm:min-w-0 sm:items-center sm:gap-2.5">
                              <span className="font-ticker col-start-1 row-start-1 sm:w-12 shrink-0 text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                                {briefInsiderBuy.ticker}
                              </span>
                              <span className="col-start-1 row-start-1 ml-14 justify-self-start sm:ml-0 shrink-0 rounded bg-[var(--positive)]/12 px-1.5 py-0.5 text-2xs font-semibold text-[var(--positive)]">
                                Insider Buy
                              </span>
                              <span className="col-span-2 row-start-2 text-sm sm:text-xs font-medium text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                                {formatCurrencyCompact(briefInsiderBuy.totalValue)}, {formatInsiderName(briefInsiderBuy.insiderName)}
                                {briefInsiderBuy.insiderTitle ? ` (${formatInsiderTitle(briefInsiderBuy.insiderTitle)})` : ""}
                              </span>
                            </div>
                            <span className="font-mono-num col-start-2 row-start-1 shrink-0 text-xs text-[var(--text-muted)]">
                              {shortDate(briefInsiderBuy.filingDate, today)}
                            </span>
                          </Link>
                        )}
                        {highSignalDiffs.map((diff) => (
                          <Link
                            key={diff.id}
                            href={`/filings/${encodeURIComponent(diff.id)}`}
                            prefetch={false}
                            className="group grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5 sm:flex sm:justify-between px-4 py-3 transition-colors hover:bg-[var(--surface-subtle)]/60"
                          >
                            <div className="contents sm:flex sm:min-w-0 sm:items-center sm:gap-2.5">
                              <span className="font-ticker col-start-1 row-start-1 sm:w-12 shrink-0 text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                                {diff.ticker}
                              </span>
                              <span
                                className={`font-ticker col-start-1 row-start-1 ml-14 justify-self-start sm:ml-0 shrink-0 rounded px-1.5 py-0.5 text-2xs font-semibold ${
                                  diff.materiality === "High"
                                    ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                                    : "bg-[var(--surface-subtle)] text-[var(--text-secondary)]"
                                }`}
                              >
                                {diff.filingType}
                              </span>
                              <span className="col-span-2 row-start-2 text-sm sm:text-xs font-medium text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                                {withoutTrailingDate(diff.headline)}
                              </span>
                            </div>
                            <span className="font-mono-num col-start-2 row-start-1 shrink-0 text-xs text-[var(--text-muted)]">
                              {shortDate(diff.filingDate, today)}
                            </span>
                          </Link>
                        ))}
                      </div>
                    )}
                  </section>

                  {/* Insider Activity (Form 4) - compact scannable ledger */}
                  <section className="card overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)]/50 px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <h2 className="eyebrow text-[var(--text-primary)]">
                          Insider activity (Form 4)
                        </h2>
                        <span className="font-ticker text-2xs text-[var(--text-muted)]">
                          {buyCount} Buys / {sellCount} Sales
                        </span>
                      </div>
                      <div className="flex items-center gap-3 text-2xs">
                        <button
                          type="button"
                          onClick={() => setFilter("insider-buys")}
                          className="font-medium text-[var(--positive)] hover:underline cursor-pointer"
                        >
                          Buys →
                        </button>
                        <button
                          type="button"
                          onClick={() => setFilter("insider-sells")}
                          className="font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                        >
                          Sales →
                        </button>
                      </div>
                    </div>

                    {visibleInsiders.length === 0 ? (
                      <p className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                        No matching Form 4 trades in this view yet.
                      </p>
                    ) : (
                      <div className="divide-y divide-[var(--border)]">
                        {visibleInsiders.slice(0, 10).map((t) => {
                          const isBuy = t.transactionType === "Buy";
                          return (
                            <Link
                              key={t.id}
                              href={`/t/${t.ticker}?tab=insiders`}
                              prefetch={false}
                              rel="nofollow"
                              className={`group flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-[var(--surface-subtle)]/60 ${
                                isBuy ? "border-l-2 border-l-[var(--positive)]" : ""
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <span className="font-ticker w-12 shrink-0 text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                                  {t.ticker}
                                </span>
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 text-2xs font-semibold ${
                                    isBuy
                                      ? "bg-[var(--positive)]/12 text-[var(--positive)]"
                                      : "bg-[var(--amber-soft)] text-[var(--sbc)]"
                                  }`}
                                >
                                  {t.transactionType}
                                </span>
                                <span className="truncate text-xs text-[var(--text-secondary)]">
                                  <strong className="font-medium text-[var(--text-primary)]">{formatInsiderName(t.insiderName)}</strong>{" "}
                                  <span className="text-[var(--text-muted)]">({formatInsiderTitle(t.insiderTitle)})</span>
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-3">
                                <span
                                  className={`font-mono-num text-xs font-semibold ${
                                    isBuy ? "text-[var(--positive)]" : "text-[var(--text-primary)]"
                                  }`}
                                >
                                  {formatCurrencyCompact(t.totalValue)}
                                </span>
                                <span className="font-mono-num hidden text-2xs text-[var(--text-muted)] sm:inline">
                                  {shortDate(t.filingDate, today)}
                                </span>
                              </div>
                            </Link>
                          );
                        })}
                      </div>
                    )}
                  </section>
                </div>

                {/* Right Rail: Compact Market Wire + Upcoming & Recent Filings */}
                <aside className="space-y-5 lg:col-span-4">
                  <section className="card overflow-hidden">
                    <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)]/50 px-4 py-2.5">
                      <h2 className="eyebrow text-[var(--text-primary)]">
                        {selectedTicker ? `${selectedTicker} wire` : watchlistOnly ? "Watchlist wire" : "Market wire"}
                      </h2>
                      <button
                        type="button"
                        onClick={() => setFilter("headlines")}
                        className="inline-flex items-center gap-1 text-2xs font-medium text-[var(--amber)] hover:underline cursor-pointer"
                      >
                        All
                        <ArrowRight className="h-3 w-3" />
                      </button>
                    </div>

                    {loadingNews && headlines.length === 0 ? (
                      <div className="space-y-3 p-4">
                        <div className="h-10 animate-pulse rounded bg-[var(--surface-subtle)]" />
                        <div className="h-10 animate-pulse rounded bg-[var(--surface-subtle)]" />
                        <div className="h-10 animate-pulse rounded bg-[var(--surface-subtle)]" />
                      </div>
                    ) : news?.failed && news.url === newsQueryUrl ? (
                      <div className="px-4 py-6 text-center text-xs text-[var(--text-secondary)]" role="status">
                        <p>Market headlines are temporarily unavailable.</p>
                        <button type="button" className="mt-2 font-semibold text-[var(--amber)] cursor-pointer" onClick={() => setNews(null)}>
                          Retry headlines
                        </button>
                      </div>
                    ) : headlines.length === 0 ? (
                      <p className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                        No recent headlines for this view.
                      </p>
                    ) : (
                      <div className="divide-y divide-[var(--border)]">
                        {headlines.slice(0, 6).map((item, idx) => (
                          <div key={item.link} className="group px-4 py-3">
                            <div className="mb-1 flex items-center justify-between gap-2 text-2xs text-[var(--text-muted)]">
                              <span className="truncate font-medium text-[var(--text-secondary)]">
                                {item.source || "Wire"}, {formatRelativeTime(item.pubDate, headlineNow)}
                              </span>
                              {(item.tickers ?? []).length > 0 && (
                                <Link
                                  href={`/t/${item.tickers![0]}`}
                                  prefetch={false}
                                  className="font-ticker shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs font-semibold text-[var(--text-primary)] hover:text-[var(--amber)]"
                                >
                                  {item.tickers![0]}
                                </Link>
                              )}
                            </div>
                            <a
                              href={item.link}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={`block leading-snug text-[var(--text-primary)] transition-colors group-hover:text-[var(--amber)] ${
                                idx === 0 ? "text-sm font-semibold" : "text-xs font-medium"
                              }`}
                            >
                              {item.title}
                              <ArrowUpRight className="ml-1 inline-block h-3 w-3 -translate-y-0.5 text-[var(--text-muted)] group-hover:text-[var(--amber)]" />
                            </a>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  {nextFilingWindows.length > 0 && (
                    <section className="card overflow-hidden">
                      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)]/50 px-4 py-2.5">
                        <h2 className="eyebrow text-[var(--text-primary)]">Next filing window</h2>
                        <button
                          type="button"
                          onClick={() => setFilter("upcoming")}
                          className="text-2xs font-medium text-[var(--amber)] hover:underline cursor-pointer"
                        >
                          Calendar →
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-px bg-[var(--border)]">
                        {nextFilingWindows.map((item) => (
                          <Link
                            key={item.ticker}
                            href={`/t/${item.ticker}`}
                            prefetch={false}
                            className="group bg-[var(--surface)] px-3 py-2.5 transition-colors hover:bg-[var(--surface-subtle)]/60"
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-ticker text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                                {item.ticker}
                              </span>
                              <span className="font-ticker text-2xs text-[var(--text-muted)]">
                                {item.daysUntil <= 0 ? "Soon" : `~${item.daysUntil}d`}
                              </span>
                            </div>
                            <div className="mt-0.5 truncate text-2xs text-[var(--text-secondary)]">
                              {cleanEntity(item.name)}
                            </div>
                          </Link>
                        ))}
                      </div>
                    </section>
                  )}

                  {recentFilings.length > 0 && (
                    <section className="card overflow-hidden">
                      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)]/50 px-4 py-2.5">
                        <h2 className="eyebrow text-[var(--text-primary)]">Recent filings</h2>
                        <button
                          type="button"
                          onClick={() => setFilter("filings")}
                          className="text-2xs font-medium text-[var(--amber)] hover:underline cursor-pointer"
                        >
                          All →
                        </button>
                      </div>
                      <div className="divide-y divide-[var(--border)]">
                        <div className="flex items-center justify-between gap-2 px-4 pt-2 pb-1 text-2xs text-[var(--text-muted)]">
                          <span>Latest filing</span>
                          <span title="Free cash flow minus stock compensation, as a share of revenue">True FCF margin</span>
                        </div>
                        {recentFilings.slice(0, 6).map((c) => (
                          <Link
                            key={c.ticker}
                            href={`/t/${c.ticker}`}
                            prefetch={false}
                            className="group flex items-center justify-between gap-2 px-4 py-2 transition-colors hover:bg-[var(--surface-subtle)]/60"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="font-ticker w-11 shrink-0 text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                                {c.ticker}
                              </span>
                              <span className="font-mono-num text-2xs text-[var(--text-muted)]">
                                {c.lastFilingType} on {shortDate(c.lastFilingDate, today)}
                              </span>
                            </div>
                            <span
                              className={`font-mono-num shrink-0 text-xs font-medium ${
                                c.trueFcf === null || c.trueFcf >= 0
                                  ? "text-[var(--text-primary)]"
                                  : "text-[var(--negative)]"
                              }`}
                            >
                              {c.trueFcf === null ? "N/A" : formatPct(c.trueFcfMargin)}
                            </span>
                          </Link>
                        ))}
                      </div>
                    </section>
                  )}
                </aside>
              </div>
            )}

            {/* FRONT PAGE: Asymmetric Broadsheet Above the Fold (Headlines tab) */}
            {showFrontPage && (
              <section
                aria-label="Front page lead stories"
                className="mt-6 flex flex-col gap-10 border-b border-[var(--border)] pb-8"
              >
                {/* Lead: Amber's own SEC & insider signals (instant SSR) */}
                <aside aria-labelledby="feed-filings-heading" className="order-first">
                  <h2 id="feed-filings-heading" className="text-xl font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                    Today in filings
                  </h2>

                  {briefDiffs.length === 0 && !briefInsiderBuy ? (
                    <p className="mt-3 py-4 text-sm text-[var(--text-muted)]">
                      No recent SEC filing changes or insider buys in this view.
                    </p>
                  ) : (
                    <div className="mt-4 grid gap-x-8 gap-y-6 sm:grid-cols-2 lg:grid-cols-3">
                      {briefDiffs.map((diff) => (
                        <Link
                          key={diff.id}
                          href={`/filings/${encodeURIComponent(diff.id)}`}
                          prefetch={false}
                          className="group block border-t border-[var(--border)] pt-4"
                        >
                          <div className="flex items-center justify-between gap-2 text-2xs">
                            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
                              <FileDiff className="h-3 w-3" />
                              <span className="font-mono-num font-semibold text-[var(--text-primary)]">{diff.ticker}</span>
                              {diff.filingType} ({diff.materiality})
                            </span>
                            <span className="font-mono-num text-[var(--text-muted)]">
                              {shortDate(diff.filingDate, today)}
                            </span>
                          </div>
                          <h3 className="mt-1 line-clamp-2 text-base font-semibold leading-snug text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                            {withoutTrailingDate(diff.headline)}
                          </h3>
                        </Link>
                      ))}

                      {briefInsiderBuy && (
                        <Link
                          href={`/t/${briefInsiderBuy.ticker}?tab=insiders`}
                          prefetch={false}
                          rel="nofollow"
                          className="group block border-t border-[var(--border)] pt-4"
                        >
                          <div className="flex items-center justify-between gap-2 text-2xs">
                            <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--positive)]">
                              <UserCheck className="h-3 w-3" />
                              Insider Buy
                            </span>
                            <span className="font-mono-num text-[var(--text-muted)]">
                              {shortDate(briefInsiderBuy.filingDate, today)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-baseline gap-1.5">
                            <span className="font-mono-num text-xs font-semibold text-[var(--text-primary)]">
                              {briefInsiderBuy.ticker}
                            </span>
                            <h3 className="text-base font-semibold leading-snug text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                              {formatCurrencyCompact(briefInsiderBuy.totalValue)} open-market purchase
                            </h3>
                          </div>
                          <p className="mt-1 line-clamp-1 text-xs text-[var(--text-secondary)]">
                            {formatInsiderName(briefInsiderBuy.insiderName)}
                            {briefInsiderBuy.insiderTitle
                              ? ` (${formatInsiderTitle(briefInsiderBuy.insiderTitle)})`
                              : ""}
                          </p>
                        </Link>
                      )}
                    </div>
                  )}
                </aside>

                {/* Headlines: lead story + 2 secondary stories */}
                <div>
                  <h2 className="mb-4 text-xl font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                    Headlines
                  </h2>
                  {loadingNews && headlines.length === 0 ? (
                    <div className="space-y-4">
                      <div className="h-44 animate-pulse rounded-lg bg-[var(--surface)]" />
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                        <div className="h-24 animate-pulse rounded-lg bg-[var(--surface)]" />
                        <div className="h-24 animate-pulse rounded-lg bg-[var(--surface)]" />
                      </div>
                    </div>
                  ) : news?.failed && news.url === newsQueryUrl ? (
                    <div className="py-10 text-center text-sm" role="status">
                      <p>Market headlines are temporarily unavailable.</p>
                      <button type="button" className="mt-2 font-semibold text-[var(--amber)]" onClick={() => setNews(null)}>Retry headlines</button>
                    </div>
                  ) : !heroStory ? (
                    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-5 py-10 text-center text-xs text-[var(--text-secondary)]">
                      <p>
                        No recent headlines found for{" "}
                        <span className="font-semibold text-[var(--text-primary)]">
                          {selectedTicker ?? (watchlistOnly ? "your watchlist" : "this view")}
                        </span>
                        .
                      </p>
                      {watchlistOnly && !selectedTicker && (
                        <button
                          type="button"
                          onClick={() => selectScope("market")}
                          className="mt-3 inline-flex h-8 items-center rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 text-xs font-semibold text-[var(--amber)] transition-opacity hover:opacity-90 cursor-pointer"
                        >
                          Switch to All Market
                        </button>
                      )}
                    </div>
                  ) : (
                    <>
                      {/* HERO LEAD STORY */}
                      <article className="group pb-6">
                        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-2xs">
                            <span className="font-semibold text-[var(--text-secondary)]">
                              {heroStory.source || "Financial Wire"}
                            </span>
                            <span className="font-mono-num text-[var(--text-muted)]">
                              {formatRelativeTime(heroStory.pubDate, headlineNow)}
                            </span>
                          </div>

                          <div className="flex items-center gap-1.5">
                            {(heroStory.tickers ?? []).map((sym) => (
                              <Link
                                key={sym}
                                href={`/t/${sym}`}
                                prefetch={false}
                                className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 text-2xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--border)]"
                              >
                                {sym}
                              </Link>
                            ))}
                          </div>
                        </div>

                        <a
                          href={heroStory.link}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block"
                        >
                          <h3 className="text-2xl font-semibold leading-tight tracking-[-0.025em] text-[var(--text-primary)] transition-colors group-hover:text-[var(--amber)]">
                            {heroStory.title}
                            <ArrowUpRight className="ml-1.5 inline-block h-5 w-5 -translate-y-0.5 text-[var(--text-muted)] transition-colors group-hover:text-[var(--amber)]" />
                          </h3>
                        </a>

                        {/* Amber Fundamental Context Strip for the Lead Company */}
                        {heroCompany && (
                          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[var(--text-secondary)]">
                              <span className="font-semibold text-[var(--text-primary)]">
                                {cleanEntity(heroCompany.name)}
                              </span>
                              <span>
                                Mkt Cap{" "}
                                <strong className="font-mono-num text-[var(--text-primary)]">
                                  {formatCurrencyCompact(heroCompany.marketCap)}
                                </strong>
                              </span>
                              <span>
                                True FCF %{" "}
                                <strong className="font-mono-num text-[var(--text-primary)]">
                                  {formatPct(heroCompany.trueFcfMargin)}
                                </strong>
                              </span>
                              <span>
                                Priced-In Growth{" "}
                                <strong className="font-mono-num text-[var(--text-primary)]">
                                  {formatPct(heroCompany.impliedCagr)}
                                </strong>
                              </span>
                            </div>
                            <Link
                              href={`/t/${heroCompany.ticker}`}
                              prefetch={false}
                              className="inline-flex items-center gap-1 font-semibold text-[var(--amber)] hover:underline"
                            >
                              Open {heroCompany.ticker}
                              <ArrowRight className="h-3.5 w-3.5" />
                            </Link>
                          </div>
                        )}
                      </article>

                      {/* 2 SECONDARY STORIES */}
                      {secondaryStories.length > 0 && (
                        <div className="grid grid-cols-1 gap-5 border-t border-[var(--border)] pt-5 sm:grid-cols-2 sm:gap-0 sm:divide-x sm:divide-[var(--border)]">
                          {secondaryStories.map((item, idx) => (
                            <article
                              key={item.link}
                              className={`group flex flex-col justify-between ${
                                idx === 0 ? "sm:pr-5" : "sm:pl-5"
                              }`}
                            >
                              <div>
                                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-2xs">
                                  <div className="flex items-center gap-1.5 text-[var(--text-muted)]">
                                    <span className="font-semibold text-[var(--text-secondary)]">
                                      {item.source || "Financial Wire"}
                                    </span>
                                    <span className="font-mono-num">
                                      {formatRelativeTime(item.pubDate, headlineNow)}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1">
                                    {(item.tickers ?? []).map((sym) => (
                                      <Link
                                        key={sym}
                                        href={`/t/${sym}`}
                                        prefetch={false}
                                        className="font-mono-num rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 text-2xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--border)]"
                                      >
                                        {sym}
                                      </Link>
                                    ))}
                                  </div>
                                </div>
                                <a
                                  href={item.link}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="block text-base font-semibold leading-snug tracking-[-0.015em] text-[var(--text-primary)] transition-colors group-hover:text-[var(--amber)]"
                                >
                                  {item.title}
                                  <ArrowUpRight className="ml-1 inline-block h-3.5 w-3.5 -translate-y-0.5 text-[var(--text-muted)] group-hover:text-[var(--amber)]" />
                                </a>
                              </div>
                            </article>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>

              </section>
            )}

            {/* MARKET WIRE: 2-Column Editorial News List */}
            {showWire && (
              <section className="mt-7 border-t border-[var(--border)] pt-5">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h2 className="text-base font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                    {selectedTicker
                      ? `${selectedTicker} Wire`
                      : watchlistOnly
                        ? "Watchlist Wire"
                        : "Market wire"}
                  </h2>
                </div>

                <div
                  className={`grid grid-cols-1 divide-y divide-[var(--border)] border-y border-[var(--border)] ${
                    wireRight.length > 0
                      ? "lg:grid-cols-2 lg:divide-x lg:divide-y-0"
                      : ""
                  }`}
                >
                  {[wireLeft, wireRight]
                    .filter((col) => col.length > 0)
                    .map((col, colIdx) => (
                      <div
                        key={colIdx}
                        className={`divide-y divide-[var(--border)] ${
                          colIdx === 0 && wireRight.length > 0
                            ? "lg:pr-6"
                            : colIdx === 1
                              ? "lg:pl-6"
                              : ""
                        }`}
                      >
                        {col.map((item) => (
                          <div
                            key={item.link}
                            className="group py-3 transition-colors"
                          >
                            <a
                              href={item.link}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="flex items-start justify-between gap-2 text-sm font-medium leading-snug text-[var(--text-primary)] transition-colors group-hover:text-[var(--amber)]"
                            >
                              <span>{item.title}</span>
                              <ArrowUpRight
                                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-colors group-hover:text-[var(--amber)]"
                                aria-hidden="true"
                              />
                            </a>
                            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-2xs text-[var(--text-muted)]">
                              <span className="font-semibold text-[var(--text-secondary)]">
                                {item.source || "Financial Wire"}
                              </span>
                              <span className="font-mono-num">
                                {formatRelativeTime(item.pubDate, headlineNow)}
                              </span>
                              {(item.tickers ?? []).map((sym) => (
                                <Link
                                  key={sym}
                                  href={`/t/${sym}`}
                                  prefetch={false}
                                  className="font-mono-num rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 text-2xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--border)]"
                                >
                                  {sym}
                                </Link>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    ))}
                </div>

                {headlines.length > 13 && (
                  <div className="mt-3 flex justify-center">
                    <button
                      type="button"
                      onClick={() => setShowAllHeadlines((v) => !v)}
                      className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--amber)] cursor-pointer"
                    >
                      {showAllHeadlines
                        ? "Show fewer wire stories"
                        : `Show all ${headlines.length} stories`}
                    </button>
                  </div>
                )}
              </section>
            )}

            {/* SEC FILING CHANGES & 8-Ks (with integrated Topics filter) */}
            {showDiffs && (filter === "diffs" || scopedDiffs.length > 0) && (
              <section className="mt-8 border-t border-[var(--border)] pt-5">
                <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                      {selectedTheme
                        ? `SEC Filings / ${CROSS_FILING_THEMES.find((t) => t.id === selectedTheme)?.label}`
                        : selectedTicker
                          ? `${selectedTicker} Filing Changes & 8-Ks`
                          : "SEC Filing Changes & 8-Ks"}
                    </h2>
                  </div>

                  {/* Contextual Topics Filter */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-0.5 inline-flex items-center gap-1 text-2xs text-[var(--text-muted)]">
                      <Radar className="h-3 w-3 text-[var(--amber)]" />
                      Topics:
                    </span>
                    {CROSS_FILING_THEMES.map((theme) => {
                      const count = filingsByTheme.get(theme.id)?.tickers.size ?? 0;
                      const active = selectedTheme === theme.id;
                      if (count === 0 && !active) return null;
                      return (
                        <button
                          key={theme.id}
                          type="button"
                          onClick={() => {
                            setSelectedTheme(active ? null : theme.id);
                            setFilter(active ? "all" : "diffs");
                          }}
                          className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-2xs font-medium transition-colors cursor-pointer ${
                            active
                              ? "bg-[var(--text-primary)] text-[var(--bg)]"
                              : "border border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--amber-border)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <span>{theme.label}</span>
                          <span className="font-mono-num text-2xs opacity-75">
                            {count}
                          </span>
                          {active && <X className="h-3 w-3" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                  {visibleDiffs.map((d) => {
                    const isFollowing = watchlist.has(d.ticker);
                    return (
                      <article
                        key={d.id}
                        className="flex flex-col justify-between card p-5 transition-shadow hover:shadow-[0_0_0_1px_var(--border-strong)]"
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Link
                                href={`/t/${d.ticker}/filings`}
                                prefetch={false}
                                className="text-xs font-semibold text-[var(--text-primary)] hover:underline"
                              >
                                {d.ticker}
                              </Link>
                              <span
                                className={`rounded-full px-2 py-0.5 text-2xs font-medium ${
                                  d.materiality === "High"
                                    ? "bg-[var(--surface-subtle)] font-semibold text-[var(--text-primary)]"
                                    : "bg-[var(--surface-subtle)] text-[var(--text-secondary)]"
                                }`}
                              >
                                {d.filingType}, {d.materiality}
                              </span>
                              <span className="text-2xs text-[var(--text-muted)]">
                                {d.category}
                              </span>
                            </div>

                            <button
                              type="button"
                              disabled={!watchlist.canEdit}
                              onClick={() => watchlist.toggle(d.ticker)}
                              aria-label={isFollowing ? `Unfollow ${d.ticker}` : `Follow ${d.ticker}`}
                              className={`inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-2xs transition-colors cursor-pointer disabled:cursor-wait ${
                                isFollowing
                                  ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              <Star
                                className="h-3 w-3"
                                fill={isFollowing ? "currentColor" : "none"}
                              />
                              {isFollowing ? "Following" : "Follow"}
                            </button>
                          </div>

                          <Link
                            href={`/filings/${encodeURIComponent(d.id)}`}
                            prefetch={false}
                            className="mt-2 block group"
                          >
                            <h3 className="text-sm font-semibold leading-snug text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                              {withoutTrailingDate(d.headline)}
                            </h3>
                            {!isBoilerplateEightK(d) && (
                              <p className="mt-1 line-clamp-1 text-xs text-[var(--text-muted)]">
                                {d.summary}
                              </p>
                            )}
                          </Link>
                        </div>

                        <div className="mt-4 flex items-center justify-between text-2xs text-[var(--text-muted)]">
                          <span className="truncate">{d.companyName}</span>
                          <span className="font-mono-num shrink-0">{d.filingDate}</span>
                        </div>
                      </article>
                    );
                  })}
                </div>

                {matchingDiffs.length === 0 && (
                  <p className="py-4 text-sm text-[var(--text-muted)]">No filing changes match this selection.</p>
                )}
                {matchingDiffs.length > 6 && (
                  <div className="mt-3 flex justify-center">
                    <button
                      type="button"
                      onClick={() => setShowAllDiffs((prev) => !prev)}
                      className="inline-flex h-8 items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--amber)] cursor-pointer"
                    >
                      {showAllDiffs
                        ? "Show fewer SEC changes"
                        : `Show more SEC changes (${matchingDiffs.length - 6} more)`}
                    </button>
                  </div>
                )}
              </section>
            )}

            {/* BOTTOM BROADSHEET: Insider Activity + Filing Calendar / Recent SEC Filings */}
            {(showFilings || showInsiders) && (
              <div className="mt-8 grid grid-cols-1 gap-8 border-t border-[var(--border)] pt-5 lg:grid-cols-12">
                {showInsiders && (
                  <section
                    className={showFilings ? "lg:col-span-5" : "lg:col-span-12"}
                  >
                    <div className="mb-3 flex items-center justify-between gap-2">
                      <h2 className="text-base font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                        Insider activity (Form 4)
                      </h2>
                      <span className="font-mono-num text-2xs text-[var(--text-muted)]">
                        {buyCount} Buys / {sellCount} Sales
                      </span>
                    </div>

                    {visibleInsiders.length === 0 ? (
                      <div className="card p-6 text-center text-xs text-[var(--text-muted)]">
                        No matching Form 4 trades in this view yet.
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--border)] overflow-hidden card">
                        {visibleInsiders.map((t) => {
                          const isBuy = t.transactionType === "Buy";
                          return (
                            <Link
                              key={t.id}
                              href={`/t/${t.ticker}?tab=insiders`}
                              prefetch={false}
                              rel="nofollow"
                              className={`block px-4 py-3 transition-colors hover:bg-[var(--surface-subtle)] ${
                                isBuy ? "border-l-2 border-l-[var(--positive)]" : ""
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono-num text-xs font-semibold text-[var(--text-primary)]">
                                    {t.ticker}
                                  </span>
                                  <span
                                    className={`rounded-lg px-1.5 py-0.5 text-2xs font-semibold ${
                                      isBuy
                                        ? "bg-[var(--surface-subtle)] text-[var(--positive)]"
                                        : "bg-[var(--amber-soft)] text-[var(--sbc)]"
                                    }`}
                                  >
                                    {t.transactionType}
                                  </span>
                                  <span className="font-mono-num text-2xs text-[var(--text-muted)]">
                                    {shortDate(t.filingDate, today)}
                                  </span>
                                </div>
                                <span
                                  className={`font-mono-num text-xs font-semibold ${
                                    isBuy
                                      ? "text-[var(--positive)]"
                                      : "text-[var(--text-primary)]"
                                  }`}
                                >
                                  {formatCurrencyCompact(t.totalValue)}
                                </span>
                              </div>
                              <div className="mt-1 truncate text-xs text-[var(--text-secondary)]">
                                {formatInsiderName(t.insiderName)}{" "}
                                <span className="text-[var(--text-muted)]">
                                  ({formatInsiderTitle(t.insiderTitle)})
                                </span>
                              </div>
                            </Link>
                          );
                        })}
                      </div>
                    )}
                  </section>
                )}

                {showFilings && (
                  <section
                    className={showInsiders ? "lg:col-span-7" : "lg:col-span-12"}
                  >
                    <div className="mb-3 flex items-center justify-between gap-2">
                      <h2 className="text-base font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                        Recent SEC filings
                      </h2>
                      <span className="font-mono-num text-2xs text-[var(--text-muted)]">
                        Periodic reports
                      </span>
                    </div>

                    {recentFilings.length === 0 ? (
                      <div className="card p-6 text-center text-xs text-[var(--text-muted)]">
                        No recent SEC filings for this selection yet.
                      </div>
                    ) : (
                      <>
                        <div className="divide-y divide-[var(--border)] card">
                          {recentFilings.map((c) => (
                            <Link
                              key={c.ticker}
                              href={`/t/${c.ticker}`}
                              prefetch={false}
                              className="group flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-[var(--surface-subtle)]"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-ticker text-xs font-semibold text-[var(--text-primary)]">
                                    {c.ticker}
                                  </span>
                                  <span className="truncate text-xs font-medium text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                                    {cleanEntity(c.name)}
                                  </span>
                                  <span className="font-mono-num text-2xs text-[var(--text-muted)]">
                                    {c.lastFilingType} {c.lastFilingDate}
                                  </span>
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-[var(--text-secondary)]">
                                  <span>
                                    True FCF:{" "}
                                    <strong
                                      className={`font-mono-num ${
                                        c.trueFcf === null || c.trueFcf >= 0
                                          ? "text-[var(--text-primary)]"
                                          : "text-[var(--negative)]"
                                      }`}
                                    >
                                      {c.trueFcf === null ? "N/A" : `${formatCurrencyCompact(c.trueFcf)} (${formatPct(c.trueFcfMargin)})`}
                                    </strong>
                                  </span>
                                  <span>
                                    Stock Comp:{" "}
                                  <strong className="font-mono-num text-[var(--sbc)]">
                                    {formatPct(c.sbcPctRevenue)}
                                  </strong>
                                </span>
                                <span>
                                  Priced-In Growth:{" "}
                                  <strong className="font-mono-num text-[var(--text-primary)]">
                                    {formatPct(c.impliedCagr)}
                                  </strong>
                                </span>
                              </div>
                            </div>

                            <ArrowRight className="h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--amber)]" />
                          </Link>
                        ))}
                        </div>
                      </>
                    )}
                  </section>
                )}
              </div>
            )}
          </>
        )}

        <RssFeedBanner />

        <SiteFooter />
      </main>
    </div>
  );
}
