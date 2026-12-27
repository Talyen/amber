import { gte, or } from "drizzle-orm";
import { revalidatePath, revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { filingDiffs, insiderTrades } from "@/db/schema";
import { clearValuationSnapshotMemoryCache } from "@/lib/valuation-snapshot";

async function findRecentlyChangedFilingOrInsiderTickers(): Promise<string[]> {
  const db = getDb();
  if (!db) return [];
  const sinceCreated = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const sinceFilingDate = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  try {
    const [diffRows, insiderRows] = await Promise.all([
      db
        .selectDistinct({ ticker: filingDiffs.ticker })
        .from(filingDiffs)
        .where(or(gte(filingDiffs.createdAt, sinceCreated), gte(filingDiffs.filingDate, sinceFilingDate))),
      db
        .selectDistinct({ ticker: insiderTrades.ticker })
        .from(insiderTrades)
        .where(gte(insiderTrades.filingDate, sinceFilingDate)),
    ]);
    return [...new Set([...diffRows, ...insiderRows].map((row) => row.ticker))];
  } catch {
    return [];
  }
}

export async function POST(request: Request) {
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
  if (scope !== "valuations" && scope !== "filings" && scope !== "all" && scope !== "legacy" && scope !== "universe") {
    return NextResponse.json({ error: "Unknown revalidation scope." }, { status: 400 });
  }

  if (scope === "universe") {
    revalidateTag("company-universe");
    revalidatePath("/api/search-index/compact");
    return NextResponse.json({ revalidated: true, scope });
  }

  const pathsToRevalidate = new Set<string>();

  // The snapshot tag reaches all consumers, including the ticker routes.
  // Valuation publication does not change quote or SEC caches.
  if (scope !== "filings") {
    clearValuationSnapshotMemoryCache();
    revalidateTag("valuation-snapshot");
    pathsToRevalidate.add("/portfolio");
    pathsToRevalidate.add("/api/search-index");
    pathsToRevalidate.add("/api/search-index/explore");
    pathsToRevalidate.add("/api/search-index/compare");
    pathsToRevalidate.add("/api/search-index/portfolio");
  }

  if (scope !== "valuations") {
    if (tickers && scope === "filings") {
      // Targeted revalidation: only invalidate the changed tickers plus shared index/feed routes.
      for (const ticker of tickers) {
        revalidateTag(`ticker-${ticker}`);
      }
      revalidateTag("filings");
      revalidateTag("insiders");
      revalidateTag("arena");
    } else {
      revalidateTag("companies");
      revalidateTag("filings");
      revalidateTag("insiders");
      revalidateTag("arena");
      // Also bust per-ticker tags for issuers with recent filings/Form 4s so
      // decoupled routes (/t/[ticker]/insiders, /t/[ticker]/feed.xml) stay fresh
      // without purging all 747 tickers every night.
      const recentTickers = tickers ?? (await findRecentlyChangedFilingOrInsiderTickers());
      for (const ticker of recentTickers) {
        revalidateTag(`ticker-${ticker}`);
      }
    }
    pathsToRevalidate.add("/");
    pathsToRevalidate.add("/feed");
    pathsToRevalidate.add("/feed.xml");
    pathsToRevalidate.add("/arena");
    pathsToRevalidate.add("/portfolio");
    pathsToRevalidate.add("/compare");
    pathsToRevalidate.add("/api/search-index");
    pathsToRevalidate.add("/api/search-index/explore");
    if (!skipUniverse) {
      revalidateTag("company-universe");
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

  return NextResponse.json({ revalidated: true, scope, ...(tickers ? { tickers } : {}) });
}
