import { DISCOVERY_LENSES, type DiscoveryLens } from "./insights.ts";
import { SITE_NAME, SITE_URL } from "./site.ts";

export function findLens(id: string): DiscoveryLens | undefined {
  return DISCOVERY_LENSES.find((lens) => lens.id === id.trim().toLowerCase());
}

function lensSummary(lens: DiscoveryLens) {
  return {
    lens: lens.id,
    title: lens.title,
    subtitle: lens.subtitle,
    criteria: lens.criteriaSummary,
    why_it_matters: lens.whyItMatters,
    url: `${SITE_URL}/lenses/${lens.id}`,
    api_url: `${SITE_URL}/api/v1/lenses/${lens.id}`,
  };
}

export function buildLensList() {
  return { lenses: DISCOVERY_LENSES.map(lensSummary) };
}

interface LensCompany {
  ticker: string;
  name: string;
  sector: string;
  market_cap_m: number;
  true_fcf_margin_pct: number | null;
  sbc_pct_revenue: number;
  net_dilution_4y_cagr_pct: number | null;
  implied_10y_revenue_cagr_pct: number | null;
  fair_value_upside_pct: number | null;
  url: string;
}

/** A lens's matches in the order its page ranks them, with the criteria that define it. */
export function buildLensDetail<T extends LensCompany>(lens: DiscoveryLens, result: { total_matches: number; returned: number; companies: T[] }) {
  return { ...lensSummary(lens), total_matches: result.total_matches, returned: result.returned, companies: result.companies };
}

const pct = (value: number | null) => value === null ? "N/A" : `${value.toFixed(1)}%`;
const signed = (value: number | null) => value === null ? "N/A" : `${value > 0 ? "+" : ""}${value.toFixed(1)}%`;

export function formatLensListMarkdown(list: ReturnType<typeof buildLensList>) {
  return [
    `# ${SITE_NAME} screener lenses`,
    "",
    "> Curated screens over Amber's SEC-verified coverage, each ranked the way its page ranks it.",
    "",
    "| Lens | Criteria | Why it matters |",
    "| --- | --- | --- |",
    ...list.lenses.map((l) => `| [${l.title}](${l.url}) (\`${l.lens}\`) | ${l.criteria} | ${l.why_it_matters} |`),
    "",
    `Each lens has JSON and Markdown at ${SITE_URL}/api/v1/lenses/{lens}.`,
    "",
  ].join("\n");
}

export function formatLensMarkdown(detail: ReturnType<typeof buildLensDetail>) {
  return [
    `# ${detail.title}: ${detail.subtitle}`,
    "",
    `> ${detail.criteria}. ${detail.why_it_matters} Showing ${detail.returned} of ${detail.total_matches} matches in the lens's ranking. Interactive page: ${detail.url}`,
    "",
    "| Rank | Ticker | Company | Sector | Market cap ($M) | True FCF margin | SBC / revenue | Share change (4Y/yr) | Priced-in growth (10Y) | Fair value gap |",
    "| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...detail.companies.map((c, index) =>
      `| ${index + 1} | [${c.ticker}](${c.url}) | ${c.name.replace(/\|/g, "/")} | ${c.sector} | ${c.market_cap_m.toLocaleString("en-US")} | ${pct(c.true_fcf_margin_pct)} | ${pct(c.sbc_pct_revenue)} | ${signed(c.net_dilution_4y_cagr_pct)} | ${pct(c.implied_10y_revenue_cagr_pct)} | ${signed(c.fair_value_upside_pct)} |`),
    "",
  ].join("\n");
}
