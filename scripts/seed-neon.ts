/**
 * High-Performance Chunked Neon Postgres Seeder
 *
 * Uses multi-row batch `INSERT ... ON CONFLICT DO UPDATE` so seeding
 * 150–5,000+ companies completes in seconds over Neon serverless HTTP.
 *
 * Usage:
 *   DATABASE_URL="postgres://..." pnpm db:seed
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { and, eq, getTableColumns, inArray, notInArray, sql } from "drizzle-orm";
import {
  annualFinancials,
  companies,
  filingDiffs,
  searchIndexSnapshots,
} from "../src/db/schema.ts";
import type { CompanySnapshot } from "../src/lib/finance.ts";
import type { EdgarSnapshot } from "./ingest-edgar.ts";

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

export function selectFinancialSnapshots(
  snapshots: EdgarSnapshot[],
  existingFallbackTickers: ReadonlySet<string>
) {
  return snapshots.filter((company) =>
    company.annuals.length > 0 &&
    (!company.edgarFallback || !existingFallbackTickers.has(company.ticker))
  );
}

export async function seedNeon(options: { cwd?: string; databaseUrl?: string; universePath?: string } = {}) {
  const url = options.databaseUrl ?? process.env.DATABASE_URL;
  if (!url) {
    console.log(
      "[amber-seed] DATABASE_URL is not set - skipping Neon upsert."
    );
    return;
  }

  const companiesPath = path.resolve(
    options.cwd ?? process.cwd(),
    "src/data/generated/companies.json"
  );
  const snapshots = JSON.parse(
    fs.readFileSync(companiesPath, "utf8")
  ) as EdgarSnapshot[];

  const universePath = options.universePath ?? process.env.AMBER_INGEST_UNIVERSE_PATH;
  const universe: unknown = universePath
    ? JSON.parse(fs.readFileSync(universePath, "utf8"))
    : [];
  if (!Array.isArray(universe) || !universe.every((ticker) => typeof ticker === "string" && ticker.length > 0)) {
    throw new Error("Invalid EDGAR universe file.");
  }

  const client = neon(url);
  const db = drizzle(client);

  const t0 = Date.now();
  console.log(
    `[amber-seed] Batch-upserting ${snapshots.length} companies into Neon Postgres...`
  );

  const hasQuote = (c: Pick<CompanySnapshot, "price" | "marketCap">) =>
    Number.isFinite(c.price) && c.price > 0 && Number.isFinite(c.marketCap) && c.marketCap > 0;
  const fallbackTickers = snapshots.filter((c) => c.edgarFallback).map((c) => c.ticker);
  const existingFallbacks = fallbackTickers.length > 0
    ? await db.select({ ticker: companies.ticker }).from(companies)
        .where(inArray(companies.ticker, fallbackTickers))
    : [];
  const existingFallbackTickers = new Set(existingFallbacks.map(({ ticker }) => ticker));
  const financialSnapshots = selectFinancialSnapshots(snapshots, existingFallbackTickers);
  if (existingFallbackTickers.size > 0) {
    console.log(`[amber-seed] Preserving saved financials for ${existingFallbackTickers.size} fallback ticker(s).`);
  }
  const missingQuotes = financialSnapshots.filter((c) => !hasQuote(c)).map((c) => c.ticker);
  const savedQuotes = missingQuotes.length > 0
    ? await db.select({
        ticker: companies.ticker,
        price: companies.price,
        priceAsOf: companies.priceAsOf,
        marketCap: companies.marketCap,
      }).from(companies).where(inArray(companies.ticker, missingQuotes))
    : [];
  const quoteByTicker = new Map(savedQuotes.map((quote) => [quote.ticker, quote]));
  const validSnapshots = financialSnapshots.flatMap((company) => {
    if (hasQuote(company)) return [company];
    const saved = quoteByTicker.get(company.ticker);
    return saved && hasQuote(saved) ? [{ ...company, ...saved }] : [];
  });
  const skippedInvalid = snapshots.length - existingFallbackTickers.size - validSnapshots.length;
  if (skippedInvalid > 0) {
    console.warn(
      `[amber-seed] Skipping ${skippedInvalid} ticker(s) with missing financial periods or invalid EOD valuation.`
    );
  }

  // Keep existing quotes; sync-prices owns market data updates after the first insert.
  // Replace each company's financial window in the same transaction as its filing metadata.
  let seededCompanyCount = 0;
  let seededAnnualCount = 0;
  const fresh = validSnapshots.filter((company) => !company.edgarFallback);
  const fallback = validSnapshots.filter((company) => company.edgarFallback);
  const columns = Object.entries(getTableColumns(annualFinancials));
  const incomingColumns = columns.map(([, column]) => sql`incoming.${sql.identifier(column.name)}`);
  for (const batch of [...chunk(fresh, 30), ...chunk(fallback, 30)]) {
    const companyRows = batch.map((c) => ({
      ticker: c.ticker,
      cik: c.cik,
      name: c.name,
      exchange: c.exchange,
      sector: c.sector,
      businessFacts: c.businessFacts ?? null,
      tagline: c.tagline,
      price: c.price,
      priceAsOf: c.priceAsOf ?? null,
      marketCap: c.marketCap,
      cashAndEquiv: c.cashAndEquiv,
      totalDebt: c.totalDebt,
      lastFilingType: c.lastFiling.type,
      lastFilingDate: c.lastFiling.date,
      lastFilingPeriodEnd: c.lastFiling.periodEnd,
      lastFilingAccession: c.lastFiling.accessionNumber,
      defaultDcf: c.defaultDcf,
      priceHistory: c.priceHistory ?? null,
      quarterlyFinancials:
        c.quarterlyFinancials && c.quarterlyFinancials.length >= 4
          ? c.quarterlyFinancials
          : null,
      isActive: true,
      updatedAt: new Date(),
    }));
    const annualRows = batch.flatMap((c) =>
      c.annuals.map((a, i) => ({
        id: `${c.ticker}:${a.fiscalYear}`,
        ticker: c.ticker,
        fiscalYear: a.fiscalYear,
        sortOrder: i,
        revenue: a.revenue,
        operatingCashFlow: a.operatingCashFlow,
        capex: a.capex,
        sbc: a.sbc,
        buybacks: a.buybacks,
        dilutedShares: a.dilutedShares,
        grossProfit: a.grossProfit ?? null,
        rdExpense: a.rdExpense ?? null,
        sgaExpense: a.sgaExpense ?? null,
        operatingIncome: a.operatingIncome ?? null,
        netIncome: a.netIncome ?? null,
        stockholdersEquity: a.stockholdersEquity ?? null,
        depreciationAmortization: a.depreciationAmortization ?? null,
        goodwillIntangibles: a.goodwillIntangibles ?? null,
        preferredEquity: a.preferredEquity ?? null,
        preferredDividends: a.preferredDividends ?? null,
        dividendsPaid: a.dividendsPaid ?? null,
        periodEndDate: a.periodEndDate ?? null,
        cashAndEquiv: a.cashAndEquiv ?? null,
        totalDebt: a.totalDebt ?? null,
      }))
    );

    const insertCompanies = db.insert(companies).values(companyRows);
    if (batch[0].edgarFallback) {
      // A concurrent insert aborts this whole batch, preserving the newer row.
      await db.batch([insertCompanies, db.insert(annualFinancials).values(annualRows)]);
      seededCompanyCount += batch.length;
      seededAnnualCount += annualRows.length;
      continue;
    }

    const nextSector = sql`case when ${companies.cik} = excluded.cik
      and ${companies.businessFacts}->>'sic' is not null and excluded.business_facts->>'sic' is null
      then ${companies.sector} else excluded.sector end`;
    const nextBusinessFacts = sql`case when ${companies.cik} = excluded.cik
      then nullif(coalesce(${companies.businessFacts}, '{}'::jsonb) ||
        coalesce(excluded.business_facts, '{}'::jsonb), '{}'::jsonb)
      else excluded.business_facts end`;

    const accepted = insertCompanies.onConflictDoUpdate({
      target: companies.ticker,
      setWhere: sql`(excluded.last_filing_period_end, excluded.last_filing_date) >=
        (${companies.lastFilingPeriodEnd}, ${companies.lastFilingDate})
        and (
          ${companies.cik} is distinct from excluded.cik
          or ${companies.name} is distinct from excluded.name
          or ${companies.exchange} is distinct from excluded.exchange
          or ${companies.sector} is distinct from (${nextSector})
          or ${companies.businessFacts} is distinct from (${nextBusinessFacts})
          or ${companies.tagline} is distinct from excluded.tagline
          or ${companies.cashAndEquiv} is distinct from excluded.cash_and_equiv
          or ${companies.totalDebt} is distinct from excluded.total_debt
          or ${companies.lastFilingType} is distinct from excluded.last_filing_type
          or ${companies.lastFilingDate} is distinct from excluded.last_filing_date
          or ${companies.lastFilingPeriodEnd} is distinct from excluded.last_filing_period_end
          or ${companies.lastFilingAccession} is distinct from excluded.last_filing_accession
          or ${companies.defaultDcf} is distinct from excluded.default_dcf
          or ${companies.quarterlyFinancials} is distinct from excluded.quarterly_financials
          or ${companies.isActive} is distinct from true
        )`,
      set: {
        cik: sql`excluded.cik`,
        name: sql`excluded.name`,
        exchange: sql`excluded.exchange`,
        // Without an SEC industry code the incoming sector is only a guess from the name.
        sector: nextSector,
        businessFacts: nextBusinessFacts,
        tagline: sql`excluded.tagline`,
        cashAndEquiv: sql`excluded.cash_and_equiv`,
        totalDebt: sql`excluded.total_debt`,
        lastFilingType: sql`excluded.last_filing_type`,
        lastFilingDate: sql`excluded.last_filing_date`,
        lastFilingPeriodEnd: sql`excluded.last_filing_period_end`,
        lastFilingAccession: sql`excluded.last_filing_accession`,
        defaultDcf: sql`excluded.default_dcf`,
        quarterlyFinancials: sql`excluded.quarterly_financials`,
        isActive: true,
        updatedAt: sql`excluded.updated_at`,
      },
    });

    const records = annualRows.map((row) => Object.fromEntries(
      columns.map(([key, column]) => [column.name, row[key as keyof typeof row]])
    ));
    const written = db.insert(annualFinancials).select(sql`
      select ${sql.join(incomingColumns, sql`, `)}
      from incoming join accepted on incoming.ticker = accepted.ticker
    `).onConflictDoUpdate({
      target: annualFinancials.id,
      setWhere: sql`${annualFinancials.sortOrder} is distinct from excluded.sort_order
        or ${annualFinancials.revenue} is distinct from excluded.revenue
        or ${annualFinancials.operatingCashFlow} is distinct from excluded.operating_cash_flow
        or ${annualFinancials.capex} is distinct from excluded.capex
        or ${annualFinancials.sbc} is distinct from excluded.sbc
        or ${annualFinancials.buybacks} is distinct from excluded.buybacks
        or ${annualFinancials.dilutedShares} is distinct from excluded.diluted_shares
        or ${annualFinancials.grossProfit} is distinct from excluded.gross_profit
        or ${annualFinancials.rdExpense} is distinct from excluded.rd_expense
        or ${annualFinancials.sgaExpense} is distinct from excluded.sga_expense
        or ${annualFinancials.operatingIncome} is distinct from excluded.operating_income
        or ${annualFinancials.netIncome} is distinct from excluded.net_income
        or ${annualFinancials.stockholdersEquity} is distinct from excluded.stockholders_equity
        or ${annualFinancials.depreciationAmortization} is distinct from excluded.depreciation_amortization
        or ${annualFinancials.goodwillIntangibles} is distinct from excluded.goodwill_intangibles
        or ${annualFinancials.preferredEquity} is distinct from excluded.preferred_equity
        or ${annualFinancials.preferredDividends} is distinct from excluded.preferred_dividends
        or ${annualFinancials.dividendsPaid} is distinct from excluded.dividends_paid
        or ${annualFinancials.periodEndDate} is distinct from excluded.period_end_date
        or ${annualFinancials.cashAndEquiv} is distinct from excluded.cash_and_equiv
        or ${annualFinancials.totalDebt} is distinct from excluded.total_debt`,
      set: {
        sortOrder: sql`excluded.sort_order`,
        revenue: sql`excluded.revenue`,
        operatingCashFlow: sql`excluded.operating_cash_flow`,
        capex: sql`excluded.capex`,
        sbc: sql`excluded.sbc`,
        buybacks: sql`excluded.buybacks`,
        dilutedShares: sql`excluded.diluted_shares`,
        grossProfit: sql`excluded.gross_profit`,
        rdExpense: sql`excluded.rd_expense`,
        sgaExpense: sql`excluded.sga_expense`,
        operatingIncome: sql`excluded.operating_income`,
        netIncome: sql`excluded.net_income`,
        stockholdersEquity: sql`excluded.stockholders_equity`,
        depreciationAmortization: sql`excluded.depreciation_amortization`,
        goodwillIntangibles: sql`excluded.goodwill_intangibles`,
        preferredEquity: sql`excluded.preferred_equity`,
        preferredDividends: sql`excluded.preferred_dividends`,
        dividendsPaid: sql`excluded.dividends_paid`,
        periodEndDate: sql`excluded.period_end_date`,
        cashAndEquiv: sql`excluded.cash_and_equiv`,
        totalDebt: sql`excluded.total_debt`,
      },
    }).returning({ id: annualFinancials.id });

    const filingDates = JSON.stringify(companyRows.map((row) => ({
      ticker: row.ticker,
      filing_period_end: row.lastFilingPeriodEnd,
      filing_date: row.lastFilingDate,
    })));
    // The upsert holds each company lock until commit. Reading in a new statement
    // lets a waiting seed also see periods committed by an earlier seed.
    const [, result] = await db.batch([accepted, db.execute<{ companies: number; written: number }>(sql`
      with accepted as (
        select ${companies.ticker}
        from ${companies}
        join jsonb_to_recordset(${filingDates}::jsonb) as snapshot(ticker text, filing_period_end text, filing_date text)
          on snapshot.ticker = ${companies.ticker}
          and (snapshot.filing_period_end, snapshot.filing_date) =
            (${companies.lastFilingPeriodEnd}, ${companies.lastFilingDate})
      ),
      incoming as (
        select * from jsonb_populate_recordset(null::${annualFinancials}, ${JSON.stringify(records)}::jsonb)
      ),
      written as ${written},
      pruned as (
        delete from ${annualFinancials}
        using accepted
        where ${annualFinancials.ticker} = accepted.ticker
          and not exists (select 1 from incoming where incoming.id = ${annualFinancials.id})
      )
      select (select count(*)::int from accepted) as companies, count(*)::int as written from written
    `)]);
    seededCompanyCount += result.rows[0].companies;
    seededAnnualCount += result.rows[0].written;
  }
  const staleCount = validSnapshots.length - seededCompanyCount;
  if (staleCount > 0) {
    console.warn(`[amber-seed] Preserved newer snapshots for ${staleCount} ticker(s).`);
  }

  // Batch filing diffs without deleting previously extracted prose.
  const diffRowsFor = (snapshots: EdgarSnapshot[]) => snapshots.flatMap((c) =>
    c.filingDiffs.map((d) => ({
      id: d.id,
      ticker: c.ticker,
      filingType: d.filingType,
      filingDate: d.filingDate,
      accessionNumber: d.accessionNumber,
      section: d.section,
      category: d.category,
      materiality: d.materiality,
      headline: d.headline,
      summary: d.summary,
      priorExcerpt: d.priorExcerpt,
      currentExcerpt: d.currentExcerpt,
      signalNote: d.signalNote,
      source: d.id.includes("-llm-")
        ? "llm"
        : /-10[kq]-diff-/.test(d.id)
          ? "text-diff"
          : d.id.includes("-xbrl-")
            ? "xbrl"
            : "curated",
    }))
  );

  const diffRows = diffRowsFor(fresh);
  const fallbackDiffRows = diffRowsFor(fallback);
  for (const batch of chunk(diffRows, 100)) {
    await db
      .insert(filingDiffs)
      .values(batch)
      .onConflictDoUpdate({
        target: filingDiffs.id,
        setWhere: sql`${filingDiffs.filingType} is distinct from excluded.filing_type
          or ${filingDiffs.filingDate} is distinct from excluded.filing_date
          or ${filingDiffs.accessionNumber} is distinct from excluded.accession_number
          or ${filingDiffs.section} is distinct from excluded.section
          or ${filingDiffs.category} is distinct from excluded.category
          or ${filingDiffs.materiality} is distinct from excluded.materiality
          or ${filingDiffs.headline} is distinct from excluded.headline
          or ${filingDiffs.summary} is distinct from excluded.summary
          or ${filingDiffs.priorExcerpt} is distinct from excluded.prior_excerpt
          or ${filingDiffs.currentExcerpt} is distinct from excluded.current_excerpt
          or ${filingDiffs.signalNote} is distinct from excluded.signal_note
          or ${filingDiffs.source} is distinct from excluded.source`,
        set: {
          filingType: sql`excluded.filing_type`,
          filingDate: sql`excluded.filing_date`,
          accessionNumber: sql`excluded.accession_number`,
          section: sql`excluded.section`,
          category: sql`excluded.category`,
          materiality: sql`excluded.materiality`,
          headline: sql`excluded.headline`,
          summary: sql`excluded.summary`,
          priorExcerpt: sql`excluded.prior_excerpt`,
          currentExcerpt: sql`excluded.current_excerpt`,
          signalNote: sql`excluded.signal_note`,
          source: sql`excluded.source`,
        },
      });
  }
  for (const batch of chunk(fallbackDiffRows, 100)) {
    await db.insert(filingDiffs).values(batch).onConflictDoNothing();
  }

  // Use the directory selection so failed company fetches leave existing rows active.
  const selectedTickers = new Set(universe);
  if (validSnapshots.length >= 50 && validSnapshots.every((company) => selectedTickers.has(company.ticker))) {
    await db
      .update(companies)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(companies.isActive, true), notInArray(companies.ticker, universe)));
  }

  // Invalidate any cached search-index snapshot so the next read rebuilds from fresh filings.
  try {
    await db.delete(searchIndexSnapshots);
  } catch {
    // Ignore if migration has not yet been applied in disposable environments.
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(
    `[amber-seed] ✓ Batch-seeded ${seededCompanyCount} companies (${seededAnnualCount} financial periods, ${diffRows.length + fallbackDiffRows.length} diffs) into Neon in ${elapsed}s.`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await seedNeon();
}
