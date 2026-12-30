import { metric } from "@vercel/functions";
import { parseDistributionEvent } from "@/lib/distribution";
import { consumeQuota } from "@/lib/public-api";
import { isSameOrigin } from "@/lib/request-origin";

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return new Response(null, { status: 403 });
  }
  if (request.headers.get("sec-gpc") === "1" || request.headers.get("dnt") === "1") {
    return new Response(null, { status: 204 });
  }
  if (!request.headers.get("content-type")?.startsWith("application/json") ||
      Number(request.headers.get("content-length")) > 512) {
    return new Response(null, { status: 400 });
  }
  const event = parseDistributionEvent(await request.json().catch(() => null));
  if (!event) return new Response(null, { status: 400 });

  if (!(await consumeQuota(request, "distribution", 120)).allowed) {
    return new Response(null, { status: 429 });
  }

  // Record as a Vercel custom metric so isolated chart exports and embed clicks
  // do not wake Neon Postgres for a 5-minute compute window.
  try {
    metric("distribution.events", 1, {
      route: event.route,
      event: event.event,
      source: event.source,
    });
  } catch (error) {
    console.error("[amber-distribution] Metric unavailable:", error);
  }
  return new Response(null, { status: 204 });
}
