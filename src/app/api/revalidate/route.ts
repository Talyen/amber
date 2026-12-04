import { revalidatePath, revalidateTag } from "next/cache";
import { NextResponse } from "next/server";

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
  try {
    const body = await request.json();
    // Compatible with ingestion and valuation runs started before this release.
    scope = body?.scope ?? (Array.isArray(body?.tickers) ? "legacy" : "filings");
  } catch {
    return NextResponse.json({ error: "Expected a JSON request body." }, { status: 400 });
  }
  if (scope !== "valuations" && scope !== "filings" && scope !== "legacy") {
    return NextResponse.json({ error: "Unknown revalidation scope." }, { status: 400 });
  }

  // The snapshot tag reaches all consumers, including the ticker routes.
  // Valuation publication does not change quote or SEC caches.
  if (scope !== "filings") {
    revalidateTag("valuation-snapshot");
    revalidatePath("/portfolio");
    revalidatePath("/api/search-index");
  }

  if (scope !== "valuations") {
    revalidateTag("companies");
    revalidateTag("filings");
    revalidateTag("insiders");
    revalidateTag("arena");
    revalidatePath("/");
    revalidatePath("/feed");
    revalidatePath("/feed.xml");
    revalidatePath("/arena");
    revalidatePath("/portfolio");
    revalidatePath("/compare");
    revalidatePath("/api/search-index");
    revalidatePath("/api/search-index/compact");
    revalidatePath("/api/compare-history");
  }

  return NextResponse.json({ revalidated: true, scope });
}
