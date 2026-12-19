import { revalidatePath, revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { clearValuationSnapshotMemoryCache } from "@/lib/valuation-snapshot";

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
  try {
    const body = await request.json();
    // Compatible with ingestion and valuation runs started before this release.
    scope = body?.scope ?? (Array.isArray(body?.tickers) ? "legacy" : "filings");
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

  // The snapshot tag reaches all consumers, including the ticker routes.
  // Valuation publication does not change quote or SEC caches.
  if (scope !== "filings") {
    clearValuationSnapshotMemoryCache();
    revalidateTag("valuation-snapshot");
    revalidatePath("/portfolio");
    revalidatePath("/api/search-index");
    revalidatePath("/api/search-index/compare");
    revalidatePath("/api/search-index/portfolio");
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
    }
    revalidatePath("/");
    revalidatePath("/feed");
    revalidatePath("/feed.xml");
    revalidatePath("/arena");
    revalidatePath("/portfolio");
    revalidatePath("/compare");
    revalidatePath("/api/search-index");
    revalidatePath("/api/search-index/compact");
    revalidatePath("/api/search-index/compare");
    revalidatePath("/api/search-index/portfolio");
    revalidatePath("/api/search-index/presets");
    revalidatePath("/api/compare-history");
  }

  return NextResponse.json({ revalidated: true, scope, ...(tickers ? { tickers } : {}) });
}
