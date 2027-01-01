import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { Client } from "pg";

const testPostgresUrl = process.env.AMBER_TEST_POSTGRES_URL;
export const skipWithoutPostgres = !testPostgresUrl && "Set AMBER_TEST_POSTGRES_URL to a local Postgres server";

export function readMigration(file: string) {
  return readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), "utf8");
}

export async function createTestDatabase(t: TestContext, prefix: "amber_test" | "amber_browser" = "amber_test") {
  const server = new URL(testPostgresUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(server.hostname), "Use a local Postgres server.");
  const name = `${prefix}_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: server.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  const url = new URL(server.href);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.href, query_timeout: 10_000 });
  t.after(async () => {
    await client.end().catch(() => {});
    try { await admin.query(`DROP DATABASE ${name}`); } finally { await admin.end(); }
  });
  await client.connect();
  return { url, client };
}

export interface SeedCompanyInput {
  ticker: string;
  cik?: string;
  name?: string;
  exchange?: string;
  sector?: string;
  tagline?: string;
  price?: number;
  priceAsOf?: string | null;
  marketCap?: number;
  cashAndEquiv?: number;
  totalDebt?: number;
  lastFilingType?: string;
  lastFilingDate?: string;
  lastFilingPeriodEnd?: string;
  lastFilingAccession?: string;
  defaultDcf?: string;
  isActive?: boolean;
}

export async function seedCompany(client: Client, input: SeedCompanyInput) {
  await client.query(
    `INSERT INTO companies (
       ticker, cik, name, exchange, sector, tagline, price, price_as_of, market_cap,
       cash_and_equiv, total_debt, last_filing_type, last_filing_date, last_filing_period_end,
       last_filing_accession, default_dcf, is_active
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (ticker) DO NOTHING`,
    [
      input.ticker,
      input.cik ?? "1045810",
      input.name ?? input.ticker,
      input.exchange ?? "NASDAQ",
      input.sector ?? "Semiconductors",
      input.tagline ?? "",
      input.price ?? 100,
      input.priceAsOf ?? null,
      input.marketCap ?? 1000,
      input.cashAndEquiv ?? 0,
      input.totalDebt ?? 0,
      input.lastFilingType ?? "10-Q",
      input.lastFilingDate ?? "2026-01-15",
      input.lastFilingPeriodEnd ?? "2025-12-31",
      input.lastFilingAccession ?? "fixture",
      input.defaultDcf ?? "{}",
      input.isActive ?? true,
    ],
  );
}
