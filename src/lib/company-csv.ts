import type { PublicCompanyPayload } from "./agentic-data.ts";
import { csvCell } from "./csv.ts";

export type CompanyCsvField = keyof ReturnType<typeof toCompanyCsvRecord>;

export function toCompanyCsvRecord(payload: PublicCompanyPayload) {
  const status = payload.metrics.reverse_dcf?.status;
  const valued = payload.officialValuation?.status === "valued" ? payload.officialValuation : null;
  return {
    ticker: payload.ticker,
    name: payload.name,
    sector: payload.sector,
    price_usd: payload.price_usd,
    price_as_of: payload.price_as_of ?? "",
    market_cap_m: payload.market_cap_m,
    enterprise_value_m: payload.enterprise_value_m,
    revenue_m: payload.metrics.revenue_m,
    reported_fcf_m: payload.metrics.reported_fcf_m ?? "",
    sbc_m: payload.metrics.sbc_m,
    sbc_pct_revenue: payload.metrics.sbc_pct_revenue,
    true_fcf_m: payload.metrics.true_fcf_m ?? "",
    true_fcf_margin_pct: payload.metrics.true_fcf_margin_pct ?? "",
    diluted_shares_m: payload.metrics.diluted_shares_m,
    net_dilution_4y_cagr_pct: payload.metrics.net_dilution_4y_cagr_pct ?? "",
    // A numeric spreadsheet cell cannot carry the inequality shown in Markdown.
    implied_10y_revenue_cagr_pct: status && status !== "solved" ? "" : payload.metrics.implied_10y_revenue_cagr_pct ?? "",
    fair_value_usd: valued ? valued.fairValue : "",
    five_year_target_usd: valued ? valued.fiveYearTarget : "",
    valuation_date: valued ? valued.valuationDate : "",
    latest_period: payload.latest_period,
    url: payload.urls.overview,
  };
}

export const COMPANY_CSV_FIELDS = [
  "ticker",
  "name",
  "sector",
  "price_usd",
  "price_as_of",
  "market_cap_m",
  "enterprise_value_m",
  "revenue_m",
  "reported_fcf_m",
  "sbc_m",
  "sbc_pct_revenue",
  "true_fcf_m",
  "true_fcf_margin_pct",
  "diluted_shares_m",
  "net_dilution_4y_cagr_pct",
  "implied_10y_revenue_cagr_pct",
  "fair_value_usd",
  "five_year_target_usd",
  "valuation_date",
  "latest_period",
  "url",
] as const satisfies readonly CompanyCsvField[];

export function formatCompanyCsv(payload: PublicCompanyPayload): string {
  const record = toCompanyCsvRecord(payload);
  const header = COMPANY_CSV_FIELDS.join(",");
  const row = COMPANY_CSV_FIELDS.map((key) => csvCell(record[key])).join(",");
  return `${header}\n${row}\n`;
}

export function getCompanyCsvField(
  payload: PublicCompanyPayload,
  field: string,
  { quoted = false }: { quoted?: boolean } = {},
): { ok: true; value: string } | { ok: false } {
  if (!(COMPANY_CSV_FIELDS as readonly string[]).includes(field)) {
    return { ok: false };
  }
  const record = toCompanyCsvRecord(payload);
  const cell = record[field as CompanyCsvField];
  return { ok: true, value: `${quoted ? csvCell(cell) : cell}\n` };
}

export interface ScreenerCsvRow {
  ticker: string;
  name: string;
  sector: string;
  market_cap_m: number;
  true_fcf_m: number | null;
  true_fcf_margin_pct: number | null;
  sbc_pct_revenue: number;
  net_dilution_4y_cagr_pct: number | null;
  implied_10y_revenue_cagr_pct: number | null;
  fair_value_usd: number | null;
  url: string;
}

const SCREENER_CSV_COLUMNS = [
  "ticker",
  "name",
  "sector",
  "market_cap_m",
  "true_fcf_m",
  "true_fcf_margin_pct",
  "sbc_pct_revenue",
  "net_dilution_4y_cagr_pct",
  "implied_10y_revenue_cagr_pct",
  "fair_value_usd",
  "url",
] as const satisfies readonly (keyof ScreenerCsvRow)[];

export function formatScreenerCsv(companies: readonly ScreenerCsvRow[]): string {
  const header = SCREENER_CSV_COLUMNS.join(",");
  const rows = companies.map((company) =>
    SCREENER_CSV_COLUMNS.map((col) => csvCell(company[col])).join(",")
  );
  return `${header}\n${rows.join("\n")}${rows.length > 0 ? "\n" : ""}`;
}
