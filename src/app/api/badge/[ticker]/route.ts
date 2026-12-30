import { getFundamentalsIndex } from "@/data/repository";
import { formatCurrencyCompact, formatAnnualRate, formatPct } from "@/lib/finance";

type BadgeMetric = "true-fcf" | "sbc" | "implied-growth" | "dilution";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function estimateTextWidth(text: string): number {
  return Math.round(text.length * 6.5) + 14;
}

function renderBadgeSvg(label: string, value: string): string {
  const safeLabel = escapeXml(label);
  const safeValue = escapeXml(value);
  const labelWidth = estimateTextWidth(label);
  const valueWidth = estimateTextWidth(value);
  const totalWidth = labelWidth + valueWidth;
  const labelCenter = Math.round(labelWidth / 2);
  const valueCenter = Math.round(labelWidth + valueWidth / 2);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="22" role="img" aria-label="${safeLabel}: ${safeValue}">`,
    `  <title>${safeLabel}: ${safeValue}</title>`,
    `  <clipPath id="r"><rect width="${totalWidth}" height="22" rx="4" fill="#fff"/></clipPath>`,
    `  <g clip-path="url(#r)">`,
    `    <rect width="${labelWidth}" height="22" fill="#18181b"/>`,
    `    <rect x="${labelWidth}" width="${valueWidth}" height="22" fill="#d97706"/>`,
    `  </g>`,
    `  <g fill="#ffffff" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace" font-size="11" font-weight="600">`,
    `    <text x="${labelCenter}" y="15">${safeLabel}</text>`,
    `    <text x="${valueCenter}" y="15">${safeValue}</text>`,
    `  </g>`,
    `</svg>`,
  ].join("\n");
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ ticker: string }> }
) {
  const { ticker } = await params;
  const normalized = ticker.trim().toUpperCase();
  const metricParam = new URL(request.url).searchParams.get("metric") ?? "true-fcf";
  const metric: BadgeMetric =
    metricParam === "sbc" || metricParam === "implied-growth" || metricParam === "dilution"
      ? metricParam
      : "true-fcf";

  const entries = /^[A-Z0-9.-]{1,10}$/.test(normalized) ? await getFundamentalsIndex() : [];
  const entry = entries.find((e) => e.ticker === normalized);

  if (!entry) {
    const svg = renderBadgeSvg("Amber", `${normalized} not found`);
    return new Response(svg, {
      status: 404,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=3600",
      },
    });
  }

  let label = `${entry.ticker} True FCF`;
  let value = entry.scenarioBasis.equityLensOnly
    ? entry.priceToTbv
      ? `P/TBV ${entry.priceToTbv.toFixed(2)}x`
      : entry.priceToFfo
        ? `P/FFO ${entry.priceToFfo.toFixed(1)}x`
        : "Sector Native"
    : `${formatCurrencyCompact(entry.trueFcf)} (${formatPct(entry.trueFcfMargin)})`;

  if (metric === "sbc") {
    label = `${entry.ticker} SBC`;
    value = `${formatCurrencyCompact(entry.sbc)} (${formatPct(entry.sbcPctRevenue)} rev)`;
  } else if (metric === "implied-growth") {
    label = `${entry.ticker} Implied 10Y`;
    value = entry.impliedCagr !== null ? `${formatPct(entry.impliedCagr, true)}/yr` : "N/A";
  } else if (metric === "dilution") {
    label = `${entry.ticker} 4Y Shares`;
    value = formatAnnualRate(entry.netDilutionCagr);
  }

  const svg = renderBadgeSvg(label, value);
  return new Response(svg, {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400",
    },
  });
}
