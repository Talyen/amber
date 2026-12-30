import { metric } from "@vercel/functions";
import { gte, or } from "drizzle-orm";
import { revalidatePath, revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { warmMarketCaches } from "@/data/cache-warmer";
import { getDb } from "@/db";
import { filingDiffs, insiderTrades } from "@/db/schema";
import { clearValuationSnapshotMemoryCache } from "@/lib/valuation-snapshot";

async function findRecentlyChangedFilingOrInsiderTickers(): Promise<{
  filingTickers: string[];
  insiderTickers: string[];
}> {
  const db = getDb();
  if (!db) return { filingTickers: [], insiderTickers: [] };
  // Nightly ingestion runs every 24h Tue-Sat. A 28h createdAt window and 2-day
  // filingDate window cover late-day SEC filings and workflow jitter without
  // re-purging the same buckets for four consecutive nights.
  const sinceCreated = new Date(Date.now() - 28 * 60 * 60 * 1000);
  const sinceFilingDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  try {
    const [diffRows, insiderRows] = await db.batch([
      db
        .selectDistinct({ ticker: filingDiffs.ticker })
        .from(filingDiffs)
        .where(or(gte(filingDiffs.createdAt, sinceCreated), gte(filingDiffs.filingDate, sinceFilingDate))),
      db
        .selectDistinct({ ticker: insiderTrades.ticker })
        .from(insiderTrades)
        .where(gte(insiderTrades.filingDate, sinceFilingDate)),
    ]);
    return {
      filingTickers: [...new Set(diffRows.map((row) => row.ticker))],
      insiderTickers: [...new Set(insiderRows.map((row) => row.ticker))],
    };
  } catch {
    return { filingTickers: [], insiderTickers: [] };
  }
}

export async function POST(request: Request) {
  const startedAt = performance.now();
  const secret = process.env.REVALIDATE_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "REVALIDATE_SECRET is not configured on the server." },
      { status: 503 }
    );
  }

  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let scope: string;
  let tickers: string[] | null = null;
  let skipUniverse = false;
  try {
    const body = await request.json();
    // Compatible with ingestion and valuation runs started before this release.
    scope = body?.scope ?? (Array.isArray(body?.tickers) ? "legacy" : "filings");
    skipUniverse = body?.skipUniverse === true;
    if (Array.isArray(body?.tickers)) {
      const normalized: string[] = [...new Set<string>(
        body.tickers
          .filter((t: unknown): t is string => typeof t === "string")
          .map((t: string) => t.trim().toUpperCase())
          .filter((t: string) => /^[A-Z0-9.-]{1,10}$/.test(t))
      )];
      if (normalized.length > 0) tickers = normalized;
    }
  } catch {
    return NextResponse.json({ error: "Expected a JSON request body." }, { status: 400 });
  }
  if (scope !== "valuations" && scope !== "filings" && scope !== "all" && scope !== "legacy" && scope !== "universe" && scope !== "warm") {
    return NextResponse.json({ error: "Unknown revalidation scope." }, { status: 400 });
  }

  // Send this as its own request: a purge only takes effect once its request ends.
  if (scope === "warm") {
    const groups = await warmMarketCaches();
    metric("revalidate.requests", 1, { scope, outcome: "ok" });
    metric("revalidate.duration_ms", performance.now() - startedAt, { scope });
    return NextResponse.json({ warmed: true, scope, groups });
  }

  if (scope === "universe") {
    revalidateTag("company-universe", { expire: 0 });
    revalidatePath("/api/search-index/compact");
    metric("revalidate.requests", 1, { scope, outcome: "ok" });
    metric("revalidate.duration_ms", performance.now() - startedAt, { scope });
    return NextResponse.json({ revalidated: true, scope });
  }

  const pathsToRevalidate = new Set<string>();

  // The snapshot tag reaches all consumers, including the ticker routes.
  // Valuation publication does not change quote or SEC caches.
  if (scope !== "filings") {
    clearValuationSnapshotMemoryCache();
    revalidateTag("valuation-snapshot", { expire: 0 });
    pathsToRevalidate.add("/portfolio");
    pathsToRevalidate.add("/api/search-index");
    pathsToRevalidate.add("/api/search-index/explore");
    pathsToRevalidate.add("/api/search-index/compare");
    pathsToRevalidate.add("/api/search-index/portfolio");
  }

  if (scope !== "valuations") {
    const { filingTickers, insiderTickers } = tickers
      ? { filingTickers: tickers, insiderTickers: tickers }
      : await findRecentlyChangedFilingOrInsiderTickers();
    const disclosurePrefixes = new Set([...filingTickers, ...insiderTickers].map((ticker) => ticker[0]));
    for (const prefix of disclosurePrefixes) {
      revalidateTag(`market-disclosures-${prefix}`, { expire: 0 });
    }
    const purgeGlobalCompanies = !tickers || scope !== "filings";
    if (purgeGlobalCompanies) {
      revalidateTag("companies", { expire: 0 });
    } else {
      for (const prefix of new Set(filingTickers.map((ticker) => ticker[0]))) {
        revalidateTag(`market-fundamentals-${prefix}`, { expire: 0 });
      }
    }
    // Invalidate only the specific tickers that had new filings or insider trades.
    // Nightly runs use stale-while-revalidate ("max") so visitors never block on
    // foreground regeneration; explicit targeted purges expire immediately.
    const pageProfile = tickers ? { expire: 0 } : "max";
    for (const ticker of filingTickers) {
      revalidateTag(`ticker-fundamentals-${ticker}`, pageProfile);
      revalidateTag(`ticker-filings-${ticker}`, pageProfile);
    }
    for (const ticker of insiderTickers) {
      revalidateTag(`ticker-insiders-${ticker}`, pageProfile);
    }
    revalidateTag("filings", { expire: 0 });
    revalidateTag("insiders", { expire: 0 });
    revalidateTag("arena", { expire: 0 });
    pathsToRevalidate.add("/");
    pathsToRevalidate.add("/feed");
    pathsToRevalidate.add("/feed.xml");
    pathsToRevalidate.add("/arena");
    pathsToRevalidate.add("/portfolio");
    pathsToRevalidate.add("/compare");
    pathsToRevalidate.add("/api/search-index");
    pathsToRevalidate.add("/api/search-index/explore");
    if (!skipUniverse) {
      revalidateTag("company-universe", { expire: 0 });
      pathsToRevalidate.add("/api/search-index/compact");
    }
    pathsToRevalidate.add("/api/search-index/compare");
    pathsToRevalidate.add("/api/search-index/portfolio");
    pathsToRevalidate.add("/api/search-index/presets");
    pathsToRevalidate.add("/api/compare-history");
  }

  for (const path of pathsToRevalidate) {
    revalidatePath(path);
  }

  metric("revalidate.requests", 1, { scope, outcome: "ok" });
  metric("revalidate.duration_ms", performance.now() - startedAt, { scope });
  return NextResponse.json({ revalidated: true, scope, ...(tickers ? { tickers } : {}) });
}
