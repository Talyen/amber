import { neon } from "@neondatabase/serverless";
import type { CompanySnapshot } from "../src/lib/finance.ts";
import type { FormationFilingCatalogs } from "./valuation-research-formation-filings.ts";

export type SourceCompany = CompanySnapshot & { updatedAt?: string };
export type ProductInputs = { provenance: string; observedAt: string; companies: SourceCompany[];
  formationFilingCatalogs?: FormationFilingCatalogs };

export type ProductQuote = {
  ticker: string; exchange: string; cik: string;
  price: number; priceAsOf: string | null; marketCap: number; volume?: number | null; source?: string;
};
export type ProductQuoteSnapshot = {
  provenance: string;
  observedAt: string;
  quotes: ProductQuote[];
};

export type CompletedPriceUpdate = Omit<ProductQuote, "priceAsOf" | "volume" | "source"> & {
  volume: number | null;
  usePriorMarketCap: boolean;
  retainPriorPriceHistory: boolean;
  priceHistory: { fiscalYear: string; price: number }[] | null;
};

const camel = (key: string) => key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
function camelRow(row: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [camel(key), value]));
}

function connection() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for a live product capture.");
  return neon(process.env.DATABASE_URL);
}

function timestamp(value: string | Date) {
  if (!value) throw new Error("The product database did not report the snapshot clock.");
  return new Date(value).toISOString();
}

export async function verifyCaptureDatabase() {
  const sql = connection();
  const [access] = await sql`
    SELECT has_table_privilege('companies', 'SELECT') AS company_read,
      has_table_privilege('companies', 'UPDATE') AS company_update,
      has_table_privilege('annual_financials', 'SELECT') AS financial_read,
      has_table_privilege('valuation_research_archives', 'SELECT') AS archive_read,
      has_table_privilege('valuation_research_archives', 'INSERT') AS archive_insert,
      has_table_privilege('valuation_research_quote_batches', 'SELECT') AS quotes_read,
      has_table_privilege('valuation_research_quote_batches', 'INSERT') AS quotes_insert,
      has_table_privilege('valuation_research_source_objects', 'SELECT') AS source_read,
      has_table_privilege('valuation_research_source_objects', 'INSERT') AS source_insert
  `;
  if (!access || Object.values(access).some((allowed) => allowed !== true)) {
    throw new Error("The capture database role lacks required product or archive permissions.");
  }
}

export async function loadProductInputs(): Promise<ProductInputs> {
  const sql = connection();
  // One PostgreSQL statement snapshot covers both the active roster and all
  // model financials. The database clock describes when they were observable.
  const rows = await sql`
    SELECT statement_timestamp() AS observed_at,
           to_jsonb(c) - ARRAY['price_history', 'quarterly_financials', 'is_active'] AS company,
           COALESCE(a.annuals, '[]'::jsonb) AS annuals
    FROM companies c
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(f) - ARRAY['id', 'ticker', 'sort_order'] ORDER BY f.sort_order) AS annuals
      FROM annual_financials f WHERE f.ticker = c.ticker
    ) a ON true
    WHERE c.is_active ORDER BY c.ticker COLLATE "C"
  `;
  if (!rows.length) throw new Error("The active product roster is empty.");
  return {
    provenance: "Amber product database, active roster and filed financials in one statement snapshot",
    observedAt: timestamp(rows[0].observed_at),
    companies: rows.map(({ company, annuals }) => {
      const row = camelRow(company);
      const { lastFilingType: type, lastFilingDate: date, lastFilingPeriodEnd: periodEnd,
        lastFilingAccession: accessionNumber, ...rest } = row;
      return {
        ...rest, lastFiling: { type, date, periodEnd, accessionNumber }, annuals: annuals.map(camelRow),
      } as SourceCompany;
    }),
  };
}

export async function loadProductQuotes(session: string): Promise<ProductQuoteSnapshot> {
  const sql = connection();
  const [batch] = await sql`
    SELECT coalesce(batch.observed_at, statement_timestamp()) AS observed_at, batch.quotes
    FROM (VALUES (${session}::date)) AS requested(session_date)
    LEFT JOIN valuation_research_quote_batches AS batch USING (session_date)
  `;
  const quotes = ((batch.quotes ?? []) as ProductQuote[]).filter(({ volume }) =>
    typeof volume === "number" && Number.isFinite(volume) && volume > 0);
  return {
    provenance: batch.quotes === null
      ? "No completed Amber product quote batch for the scheduled session"
      : quotes[0]?.source ?? "Amber product database, completed regular-session EOD quotes with reported trading volume",
    observedAt: timestamp(batch.observed_at),
    quotes,
  };
}

export async function publishResearchOnlyQuotes(session: string, quotes: ProductQuote[]) {
  if (!quotes.length || new Set(quotes.map(({ ticker }) => ticker)).size !== quotes.length ||
      quotes.some(({ priceAsOf, price, volume, source }) => priceAsOf !== session ||
        !Number.isFinite(price) || price <= 0 || (typeof volume !== "number" || !Number.isFinite(volume) || volume <= 0) || !source)) {
    throw new Error("Research close archives require one source-backed, positive-volume quote per security.");
  }
  await connection()`
    INSERT INTO valuation_research_quote_batches (session_date, observed_at, quotes)
    VALUES (${session}::date, statement_timestamp(), ${JSON.stringify(quotes)}::jsonb)
    ON CONFLICT (session_date) DO NOTHING
  `;
  return loadProductQuotes(session);
}

export async function publishProductQuoteBatch(
  sql: ReturnType<typeof neon>, session: string, prices: CompletedPriceUpdate[], archive: boolean,
) {
  if (!prices.length || new Set(prices.map(({ ticker }) => ticker)).size !== prices.length) {
    throw new Error("A completed quote batch requires one price per ticker.");
  }
  // RETURNING passes only the identities and prices written by this statement
  // to the archive. A reader cannot see a partially updated quote batch.
  const finish = archive ? `
    INSERT INTO valuation_research_quote_batches (session_date, observed_at, quotes)
    SELECT $1::date, statement_timestamp(),
      jsonb_agg(jsonb_build_object(
        'ticker', ticker, 'exchange', exchange, 'cik', cik, 'price', price,
        'priceAsOf', price_as_of::text, 'marketCap', market_cap, 'volume', volume
      ) ORDER BY ticker COLLATE "C")
    FROM written
    WHERE volume > 0 AND volume < 'Infinity'::double precision
    HAVING count(*) > 0
    ON CONFLICT (session_date) DO NOTHING
  ` : "SELECT count(*) FROM written";
  await sql.query(`
    WITH written AS (
      UPDATE companies AS company
      SET price = incoming.price,
        price_as_of = $1::date,
        market_cap = CASE WHEN incoming."usePriorMarketCap" AND company.price > 0
          THEN round(company.market_cap * incoming.price / company.price)
          ELSE incoming."marketCap" END,
        price_history = CASE WHEN incoming."retainPriorPriceHistory" THEN company.price_history
          ELSE incoming."priceHistory" END,
        updated_at = statement_timestamp()
      FROM jsonb_to_recordset($2::jsonb) AS incoming(
        ticker text, exchange text, cik text, price double precision, "marketCap" double precision, volume double precision,
        "usePriorMarketCap" boolean, "retainPriorPriceHistory" boolean, "priceHistory" jsonb
      )
      WHERE company.ticker = incoming.ticker
        AND ltrim(company.cik, '0') = ltrim(incoming.cik, '0')
        AND upper(btrim(company.exchange)) = upper(btrim(incoming.exchange))
        AND (company.price_as_of IS NULL OR company.price_as_of <= $1::date)
      RETURNING company.ticker, company.exchange, company.cik, company.price, company.price_as_of, company.market_cap,
        incoming.volume
    )
    ${finish}
  `, [session, JSON.stringify(prices)]);
}
