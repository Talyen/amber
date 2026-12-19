import type { PublicCompanyPayload } from "./agentic-data.ts";

export type CompanyCsvField = keyof ReturnType<typeof toCompanyCsvRecord>;

export function toCompanyCsvRecord(payload: PublicCompanyPayload) {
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
    net_dilution_4y_cagr_pct: payload.metrics.net_dilution_4y_cagr_pct,
    implied_10y_revenue_cagr_pct: payload.metrics.implied_10y_revenue_cagr_pct ?? "",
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

function csvEscape(value: string | number): string {
  const s = String(value);
  // Guard against spreadsheet formula injection on string cells
  const safe = /^[=+\-@\t\r]/.test(s) && typeof value === "string" ? `'${s}` : s;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function formatCompanyCsv(payload: PublicCompanyPayload): string {
  const record = toCompanyCsvRecord(payload);
  const header = COMPANY_CSV_FIELDS.join(",");
  const row = COMPANY_CSV_FIELDS.map((key) => csvEscape(record[key])).join(",");
  return `${header}\n${row}\n`;
}

export function getCompanyCsvField(
  payload: PublicCompanyPayload,
  field: string
): { ok: true; value: string } | { ok: false } {
  if (!(COMPANY_CSV_FIELDS as readonly string[]).includes(field)) {
    return { ok: false };
  }
  const record = toCompanyCsvRecord(payload);
  const raw = record[field as CompanyCsvField];
  return { ok: true, value: `${raw}\n` };
}

export interface ScreenerCsvRow {
  ticker: string;
  name: string;
  sector: string;
  market_cap_m: number;
  true_fcf_m: number | null;
  true_fcf_margin_pct: number | null;
  sbc_pct_revenue: number;
  net_dilution_4y_cagr_pct: number;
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
    SCREENER_CSV_COLUMNS.map((col) => {
      const value = company[col];
      return value === null || value === undefined ? "" : csvEscape(value);
    }).join(",")
  );
  return `${header}\n${rows.join("\n")}${rows.length > 0 ? "\n" : ""}`;
}
