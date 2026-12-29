import { NextResponse, type NextRequest } from "next/server";
import { AGENT_DISCOVERY_LINKS, AMBER_HOME_MARKDOWN } from "@/lib/agent-readiness";
import { canonicalComparisonSlug } from "@/lib/compare";
import { prefersMarkdown } from "@/lib/http-accept";

const COMPARE_PATH_RE = /^\/compare\/([^/]+)\/?$/;
const TICKER_PATH_RE = /^\/t\/([^/]+)(\/.*)?$/;
const TICKER_SEGMENT_RE = /^[A-Za-z0-9.-]{1,10}$/;

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isRead = request.method === "GET" || request.method === "HEAD";
  const wantsMarkdown = isRead && !request.headers.has("rsc") && prefersMarkdown(request.headers.get("accept"), "text/html");

  if (pathname === "/" && wantsMarkdown) {
    return new Response(request.method === "HEAD" ? null : AMBER_HOME_MARKDOWN, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "no-store",
        "Vercel-CDN-Cache-Control": "public, s-maxage=86400, stale-while-revalidate=86400",
        Vary: "Accept, RSC",
        Link: AGENT_DISCOVERY_LINKS,
      },
    });
  }

  const tickerMatch = isRead && !request.headers.has("rsc") ? pathname.match(TICKER_PATH_RE) : null;
  if (tickerMatch) {
    const rawTicker = tickerMatch[1];
    const upperTicker = rawTicker.toUpperCase();
    if (rawTicker !== upperTicker && TICKER_SEGMENT_RE.test(rawTicker)) {
      const canonical = request.nextUrl.clone();
      canonical.pathname = `/t/${upperTicker}${tickerMatch[2] ?? ""}`;
      return NextResponse.redirect(canonical, {
        status: 308,
        headers: {
          "Cache-Control": "public, max-age=86400, s-maxage=604800",
        },
      });
    }
  }

  const comparisonSlug = isRead ? pathname.match(COMPARE_PATH_RE)?.[1] : undefined;
  if (comparisonSlug) {
    const tickers = comparisonSlug.toUpperCase().split("-VS-");
    if (tickers.length === 2 && tickers.every((ticker) => TICKER_SEGMENT_RE.test(ticker)) &&
        tickers[0] !== tickers[1] && comparisonSlug !== canonicalComparisonSlug(tickers)) {
      const alias = request.nextUrl.clone();
      alias.pathname = `/api/comparison-redirect/${comparisonSlug}`;
      return NextResponse.rewrite(alias, { headers: { Link: AGENT_DISCOVERY_LINKS } });
    }
  }

  // Unmatched document URLs can fall back to a Markdown 404 after Next.js has
  // checked the actual routes. Only proxy can set the fallback flag.
  const headers = new Headers(request.headers);
  headers.delete("x-amber-markdown-fallback");
  if (wantsMarkdown) headers.set("x-amber-markdown-fallback", "1");
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: [
    "/compare/:slug",
    "/t/:ticker([^/]*[a-z][^/]*)",
    "/t/:ticker([^/]*[a-z][^/]*)/:rest*",
    {
      source: "/((?!api(?:/|$)|\\.well-known(?:/|$)|_next/static|_next/image|_vercel|favicon\\.ico|robots\\.txt|sitemap\\.xml|llms\\.txt|openapi\\.json|feed\\.xml|.*/opengraph-image|.*\\.(?:png|jpg|jpeg|gif|webp|ico|svg|xml|json|txt|woff2?|css|js|map)$).*)",
      has: [{ type: "header", key: "accept", value: ".*[Tt][Ee][Xx][Tt]/[Mm][Aa][Rr][Kk][Dd][Oo][Ww][Nn].*" }],
    },
  ],
};
