import { sql, type SQLWrapper } from "drizzle-orm";
import type { ValuationBusinessFacts } from "../lib/valuation-business.ts";
import {
  pgTable,
  text,
  boolean,
  bigint,
  date,
  doublePrecision,
  integer,
  jsonb,
  timestamp,
  primaryKey,
  uniqueIndex,
  unique,
  foreignKey,
  uuid,
  index,
  check,
  customType,
} from "drizzle-orm/pg-core";

export interface DefaultDcfJson {
  wacc: number;
  terminalMultiple: number;
  targetFcfMargin: number;
  sbcDragPct: number;
}

export interface AnnualPricePointJson {
  fiscalYear: string;
  price: number;
}

export interface QuarterlyFinancialJson {
  fiscalYear: string; // e.g. "25Q4"
  revenue: number;
  operatingCashFlow: number;
  capex: number;
  sbc: number;
  buybacks: number;
  dilutedShares: number;
}

export const apiRateWindows = pgTable(
  "api_rate_windows",
  {
    windowStart: bigint("window_start", { mode: "number" }).notNull(),
    clientKey: text("client_key").notNull(),
    used: integer("used").notNull(),
  },
  (table) => [primaryKey({ columns: [table.windowStart, table.clientKey] })],
);

export const companies = pgTable("companies", {
  ticker: text("ticker").primaryKey(),
  cik: text("cik").notNull(),
  name: text("name").notNull(),
  exchange: text("exchange").notNull(), // "NASDAQ" | "NYSE"
  sector: text("sector").notNull(),
  tagline: text("tagline").notNull(),
  price: doublePrecision("price").notNull(),
  priceAsOf: date("price_as_of"),
  marketCap: doublePrecision("market_cap").notNull(), // $M
  cashAndEquiv: doublePrecision("cash_and_equiv").notNull(), // $M
  totalDebt: doublePrecision("total_debt").notNull(), // $M
  lastFilingType: text("last_filing_type").notNull(), // "10-K" | "10-Q" | "20-F" | "40-F"
  lastFilingDate: text("last_filing_date").notNull(),
  lastFilingPeriodEnd: text("last_filing_period_end").notNull(),
  lastFilingAccession: text("last_filing_accession").notNull(),
  defaultDcf: jsonb("default_dcf").$type<DefaultDcfJson>().notNull(),
  priceHistory: jsonb("price_history").$type<AnnualPricePointJson[]>(),
  quarterlyFinancials: jsonb("quarterly_financials").$type<QuarterlyFinancialJson[]>(),
  businessFacts: jsonb("business_facts").$type<ValuationBusinessFacts>(),
  isActive: boolean("is_active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const annualFinancials = pgTable(
  "annual_financials",
  {
    id: text("id").primaryKey(), // e.g. "NVDA:FY25"
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    fiscalYear: text("fiscal_year").notNull(),
    sortOrder: integer("sort_order").notNull(),
    revenue: doublePrecision("revenue").notNull(), // $M
    operatingCashFlow: doublePrecision("operating_cash_flow").notNull(), // $M
    capex: doublePrecision("capex").notNull(), // $M
    sbc: doublePrecision("sbc").notNull(), // $M
    buybacks: doublePrecision("buybacks").notNull(), // $M
    dilutedShares: doublePrecision("diluted_shares").notNull(), // Millions
    grossProfit: doublePrecision("gross_profit"), // $M (optional)
    rdExpense: doublePrecision("rd_expense"), // $M (optional)
    sgaExpense: doublePrecision("sga_expense"), // $M (optional)
    operatingIncome: doublePrecision("operating_income"), // $M (optional)
    netIncome: doublePrecision("net_income"), // $M (optional)
    stockholdersEquity: doublePrecision("stockholders_equity"), // $M (optional, for ROIC)
    depreciationAmortization: doublePrecision("depreciation_amortization"), // $M (optional, for EBITDA)
    goodwillIntangibles: doublePrecision("goodwill_intangibles"), // $M (optional, for Bank TBV / ROTCE)
    preferredEquity: doublePrecision("preferred_equity"), // $M in stockholdersEquity (null when unestablished)
    preferredDividends: doublePrecision("preferred_dividends"), // $M
    dividendsPaid: doublePrecision("dividends_paid"), // $M (optional, cash dividends paid)
    periodEndDate: text("period_end_date"), // e.g. "2025-09-27"
    cashAndEquiv: doublePrecision("cash_and_equiv"), // $M historical cash
    totalDebt: doublePrecision("total_debt"), // $M historical debt
  },
  (table) => [
    uniqueIndex("annual_ticker_fy_idx").on(table.ticker, table.fiscalYear),
    index("annual_ticker_idx").on(table.ticker),
  ]
);

export const filingDiffs = pgTable(
  "filing_diffs",
  {
    id: text("id").primaryKey(),
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    filingType: text("filing_type").notNull(), // "10-K" | "10-Q" | "DEF 14A" | "Form 4"
    filingDate: text("filing_date").notNull(),
    accessionNumber: text("accession_number").notNull(),
    section: text("section").notNull(),
    category: text("category").notNull(),
    materiality: text("materiality").notNull(), // "High" | "Medium" | "Watch"
    headline: text("headline").notNull(),
    summary: text("summary").notNull(),
    priorExcerpt: text("prior_excerpt").notNull(),
    currentExcerpt: text("current_excerpt").notNull(),
    signalNote: text("signal_note").notNull(),
    source: text("source").notNull().default("xbrl"), // "curated" | "llm" | "text-diff" | "xbrl"
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("diffs_ticker_idx").on(table.ticker),
    index("diffs_accession_idx").on(table.accessionNumber),
    index("diffs_ticker_date_idx").on(table.ticker, table.filingDate),
    index("diffs_date_idx").on(table.filingDate.desc()),
    index("diffs_type_date_idx").on(table.filingType, table.filingDate.desc()),
  ]
);

export const filingDiffNoChanges = pgTable(
  "filing_diff_no_changes",
  {
    ticker: text("ticker").notNull().references(() => companies.ticker, { onDelete: "cascade" }),
    accessionNumber: text("accession_number").notNull(),
  },
  (table) => [primaryKey({ columns: [table.ticker, table.accessionNumber] })]
);

export const alertSubscriptions = pgTable(
  "alert_subscriptions",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    lastNotifiedAccession: text("last_notified_accession"),
    unsubscribeToken: uuid("unsubscribe_token").defaultRandom().notNull(),
    confirmationExpiresAt: timestamp("confirmation_expires_at", { withTimezone: true }),
    deliveryAccession: text("delivery_accession"),
    deliveryStartedAt: timestamp("delivery_started_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("alert_email_ticker_idx").on(table.email, table.ticker),
    uniqueIndex("alert_unsubscribe_token_idx").on(table.unsubscribeToken),
  ]
);

export const insiderTrades = pgTable(
  "insider_trades",
  {
    id: text("id").primaryKey(),
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    filingDate: text("filing_date").notNull(),
    insiderName: text("insider_name").notNull(),
    insiderTitle: text("insider_title").notNull(),
    transactionType: text("transaction_type").notNull(), // "Buy" | "Sell"
    shares: doublePrecision("shares").notNull(),
    pricePerShare: doublePrecision("price_per_share").notNull(),
    totalValue: doublePrecision("total_value").notNull(), // $M
    accessionNumber: text("accession_number").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("insider_ticker_idx").on(table.ticker),
    index("insider_ticker_date_idx").on(table.ticker, table.filingDate),
    index("insider_type_date_idx").on(table.transactionType, table.filingDate),
  ]
);

/* Better Auth core tables (stored directly in Neon Postgres - $0/mo) */
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  handle: text("handle"),
  avatarIcon: text("avatar_icon").notNull().default("compass"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [index("user_lower_handle_idx").on(sql`lower(${table.handle})`)]);

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export function arenaEntryPeriodKey({ periodKey, lockedAt }: { periodKey: SQLWrapper; lockedAt: SQLWrapper }) {
  // Use immutable date parts so the index also covers older entries without a period key.
  const utc = sql`${lockedAt} at time zone 'UTC'`;
  return sql`coalesce(${periodKey},
    lpad(extract(year from ${utc})::int::text, 4, '0') || '-' ||
    lpad(extract(month from ${utc})::int::text, 2, '0'))`;
}

export const arenaPortfolios = pgTable(
  "arena_portfolios",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    handle: text("handle").notNull(),
    title: text("title").notNull(),
    thesis: text("thesis").notNull(),
    isBot: integer("is_bot").notNull().default(0), // 1 = Strategy Bot, 0 = Community
    botTheme: text("bot_theme"),
    avatarIcon: text("avatar_icon").notNull().default("compass"),
    periodKey: text("period_key"), // e.g. "2026-11" (monthly) or "2025" (yearly)
    nav: doublePrecision("nav").notNull().default(100), // Time-Weighted NAV (starts at 100.0)
    finalReturnPct: doublePrecision("final_return_pct"), // Set when a past period closes; null = live
    lockedAt: timestamp("locked_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastRebalancedAt: timestamp("last_rebalanced_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("arena_user_idx").on(table.userId),
    index("arena_lower_handle_idx").on(sql`lower(${table.handle})`),
    index("arena_period_idx").on(table.periodKey),
    uniqueIndex("arena_open_user_period_idx")
      .on(table.userId, arenaEntryPeriodKey(table))
      .where(sql`${table.isBot} = 0 and ${table.finalReturnPct} is null`),
  ]
);

export const arenaPositions = pgTable(
  "arena_positions",
  {
    id: text("id").primaryKey(),
    portfolioId: text("portfolio_id")
      .notNull()
      .references(() => arenaPortfolios.id, { onDelete: "cascade" }),
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    weightPct: doublePrecision("weight_pct").notNull(), // Normalized 0..100
    entryPrice: doublePrecision("entry_price").notNull(), // Server-locked EOD price at entry/rebalance
    // entryPrice reflects splits through this date. Later ones are in stockSplits.
    shareBasisDate: date("share_basis_date").notNull().default(sql`(now() at time zone 'America/New_York')::date`),
  },
  (table) => [index("arena_pos_portfolio_idx").on(table.portfolioId)]
);

export const stockSplits = pgTable(
  "stock_splits",
  {
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    exDate: date("ex_date").notNull(),
    numerator: doublePrecision("numerator").notNull(), // New shares
    denominator: doublePrecision("denominator").notNull(), // Shares they replaced
  },
  (table) => [
    primaryKey({ columns: [table.ticker, table.exDate] }),
    check("stock_splits_numerator_check", sql`${table.numerator} > 0`),
    check("stock_splits_denominator_check", sql`${table.denominator} > 0`),
  ]
);

export const arenaRebalances = pgTable(
  "arena_rebalances",
  {
    id: text("id").primaryKey(),
    portfolioId: text("portfolio_id")
      .notNull()
      .references(() => arenaPortfolios.id, { onDelete: "cascade" }),
    navAtRebalance: doublePrecision("nav_at_rebalance").notNull(),
    summary: text("summary").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("arena_reb_portfolio_idx").on(table.portfolioId)]
);

export const userWatchlists = pgTable(
  "user_watchlists",
  {
    id: text("id").primaryKey(), // `${userId}:${ticker}`
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("user_watchlist_user_idx").on(table.userId)]
);

export const userValuationPresets = pgTable(
  "user_valuation_presets",
  {
    id: text("id").primaryKey(), // `${userId}:${ticker}`
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    lens: text("lens").notNull().default("fcf"), // "fcf" | "ebit" | "pe"
    revGrowth: doublePrecision("rev_growth").notNull(),
    targetMargin: doublePrecision("target_margin").notNull(),
    exitMultiple: doublePrecision("exit_multiple").notNull(),
    thesisNote: text("thesis_note"),
    isPublic: boolean("is_public").notNull().default(false),
    lastValuationAlertAt: timestamp("last_valuation_alert_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("user_valuation_presets_user_ticker_idx").on(table.userId, table.ticker),
    index("user_valuation_presets_user_idx").on(table.userId),
    index("user_valuation_presets_public_updated_idx")
      .on(table.updatedAt.desc())
      .where(sql`${table.isPublic} = true`),
    index("user_valuation_presets_public_ticker_updated_idx")
      .on(table.ticker, table.updatedAt.desc())
      .where(sql`${table.isPublic} = true`),
  ]
);

export const userValuationHistory = pgTable(
  "user_valuation_history",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ticker: text("ticker")
      .notNull()
      .references(() => companies.ticker, { onDelete: "cascade" }),
    lens: text("lens").notNull().default("fcf"),
    revGrowth: doublePrecision("rev_growth").notNull(),
    targetMargin: doublePrecision("target_margin").notNull(),
    exitMultiple: doublePrecision("exit_multiple").notNull(),
    thesisNote: text("thesis_note"),
    priceAtSave: doublePrecision("price_at_save"),
    filingDateAtSave: text("filing_date_at_save"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("user_valuation_history_user_ticker_created_idx").on(
      table.userId,
      table.ticker,
      table.createdAt
    ),
  ]
);

export const userValuationSaves = pgTable(
  "user_valuation_saves",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    ticker: text("ticker").notNull().references(() => companies.ticker, { onDelete: "cascade" }),
  },
  (table) => [index("user_valuation_saves_user_idx").on(table.userId)]
);

export const userAlertPreferences = pgTable("user_alert_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  watchlistDigest: boolean("watchlist_digest").notNull().default(false),
  includeFilingDiffs: boolean("include_filing_diffs").notNull().default(true),
  includeForm4Buys: boolean("include_form4_buys").notNull().default(true),
  includeForm8k: boolean("include_form8k").notNull().default(true),
  includeValuationTriggers: boolean("include_valuation_triggers").notNull().default(true),
  valuationIrrThreshold: doublePrecision("valuation_irr_threshold").notNull().default(15),
  lastDigestSentAt: timestamp("last_digest_sent_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export interface SavedScreenFiltersJson {
  view?: {
    lens: string;
    sort: string;
    dir: "asc" | "desc";
    query: string;
    watchlist: boolean;
  };
  group?: "sector";
  sector?: string;
  market?: "US" | "Global";
  fcf?: string;
  sbc?: string;
  imp?: string;
  dil?: string;
  cap?: string;
  minShareholderYield?: string;
  maxPtbv?: string;
  minRotce?: string;
  maxPffo?: string;
  minThesisIrr?: string;
}

export const userSavedScreens = pgTable(
  "user_saved_screens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    filters: jsonb("filters").$type<SavedScreenFiltersJson>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("user_saved_screens_user_idx").on(table.userId)]
);

export interface UserPortfolioHoldingJson {
  ticker: string;
  value: number;
}

export const userPortfolios = pgTable("user_portfolios", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  inputMode: text("input_mode").notNull().default("weight"), // "weight" | "dollars"
  holdings: jsonb("holdings").$type<UserPortfolioHoldingJson[]>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const weeklyDigestSubscribers = pgTable(
  "weekly_digest_subscribers",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    unsubscribeToken: uuid("unsubscribe_token").defaultRandom().notNull(),
    isActive: boolean("is_active").notNull().default(true),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    confirmationToken: uuid("confirmation_token"),
    confirmationExpiresAt: timestamp("confirmation_expires_at", { withTimezone: true }),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("weekly_digest_email_idx").on(table.email),
    uniqueIndex("weekly_digest_unsub_token_idx").on(table.unsubscribeToken),
    uniqueIndex("weekly_digest_confirmation_idx").on(table.confirmationToken),
  ]
);

export const weeklyDigestIssues = pgTable("weekly_digest_issues", {
  issueDate: date("issue_date").primaryKey(),
  message: jsonb("message").notNull(),
});

export const weeklyDigestDeliveries = pgTable("weekly_digest_deliveries", {
  issueDate: date("issue_date").notNull().references(() => weeklyDigestIssues.issueDate, { onDelete: "cascade" }),
  subscriberId: text("subscriber_id").notNull().references(() => weeklyDigestSubscribers.id, { onDelete: "cascade" }),
  unsubscribeToken: uuid("unsubscribe_token").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
}, (table) => [primaryKey({ columns: [table.issueDate, table.subscriberId] })]);

export const distributionCounts = pgTable("distribution_counts", {
  day: date("day").notNull(),
  routeGroup: text("route_group").notNull(),
  event: text("event").notNull(),
  sourceGroup: text("source_group").notNull(),
  count: integer("count").notNull().default(1),
}, (table) => [primaryKey({ columns: [table.day, table.routeGroup, table.event, table.sourceGroup] })]);

export const apiUsageCounts = pgTable("api_usage_counts", {
  day: date("day").notNull(),
  surface: text("surface").notNull(),
  operation: text("operation").notNull(),
  clientGroup: text("client_group").notNull(),
  outcome: text("outcome").notNull(),
  count: integer("count").notNull().default(1),
}, (table) => [primaryKey({ columns: [table.day, table.surface, table.operation, table.clientGroup, table.outcome] })]);

export const searchIndexSnapshots = pgTable("search_index_snapshots", {
  key: text("key").primaryKey(),
  exchangeDate: text("exchange_date").notNull(),
  entries: jsonb("entries").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const valuationResearchQuoteBatches = pgTable("valuation_research_quote_batches", {
  sessionDate: date("session_date").primaryKey(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  quotes: jsonb("quotes").notNull(),
}, (table) => [
  check("valuation_research_quote_batch_nonempty", sql`case when jsonb_typeof(${table.quotes}) = 'array'
    then jsonb_array_length(${table.quotes}) > 0 else false end`),
]);

export const valuationResearchArchives = pgTable("valuation_research_archives", {
  cohortKey: text("cohort_key").notNull(),
  stage: text("stage").notNull(),
  payloadSha256: text("payload_sha256").notNull(),
  payloadBase64: text("payload_base64").notNull(),
  parentCheckpoint: text("parent_checkpoint"),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.cohortKey, table.stage] }),
  check("valuation_research_archive_cohort", sql`${table.cohortKey} ~ '^[0-9]{4}q[1-4]$'`),
  check("valuation_research_archive_stage", sql`${table.stage} in ('prepared', 'prepared-close', 'decision', 'entry', 'review', 'monitor')
    or ${table.stage} ~ '^checkpoint-[1357]-[a-f0-9]{64}$'`),
  check("valuation_research_archive_digest", sql`${table.payloadSha256} = encode(sha256(decode(${table.payloadBase64}, 'base64')), 'hex')`),
  check("valuation_research_checkpoint_parent", sql`case when ${table.stage} like 'checkpoint-%'
    then ${table.parentCheckpoint} is not null and
      (${table.parentCheckpoint} = 'root' or ${table.parentCheckpoint} ~ '^[a-f0-9]{64}$')
    else ${table.parentCheckpoint} is null end`),
  uniqueIndex("valuation_research_single_checkpoint_successor_idx")
    .on(table.cohortKey, sql`split_part(${table.stage}, '-', 2)`, table.parentCheckpoint)
    .where(sql`${table.parentCheckpoint} is not null`),
]);

export const valuationResearchSourceObjects = pgTable("valuation_research_source_objects", {
  sourceSha256: text("source_sha256").primaryKey(),
  gzipSha256: text("gzip_sha256").notNull(),
  gzipBase64: text("gzip_base64").notNull(),
}, (table) => [
  check("valuation_research_source_digest", sql`${table.sourceSha256} ~ '^[a-f0-9]{64}$'
    and ${table.gzipSha256} = encode(sha256(decode(${table.gzipBase64}, 'base64')), 'hex')`),
]);

const researchPreparationBytes = customType<{ data: Buffer }>({
  dataType: () => "bytea",
});

export const valuationResearchPartialQuotes = pgTable("valuation_research_partial_quotes", {
  sessionDate: date("session_date").notNull(),
  rosterSha256: text("roster_sha256").notNull(),
  payloadSha256: text("payload_sha256").notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  payload: researchPreparationBytes("payload").notNull(),
}, (table) => [
  primaryKey({ columns: [table.sessionDate, table.rosterSha256, table.payloadSha256] }),
  check("valuation_partial_quote_roster", sql`${table.rosterSha256} ~ '^[a-f0-9]{64}$'`),
  check("valuation_partial_quote_payload", sql`octet_length(${table.payload}) BETWEEN 1 AND 1048576
    AND ${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
]);

export const valuationResearchProductEntries = pgTable("valuation_research_product_entries", {
  quarter: text("quarter").notNull(),
  revisionSha256: text("revision_sha256").notNull(),
  parentSha256: text("parent_sha256"),
  decisionSha256: text("decision_sha256").notNull(),
  originalEntrySha256: text("original_entry_sha256").notNull(),
  payload: researchPreparationBytes("payload").notNull(),
  sourceSha256s: text("source_sha256s").array().notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.quarter, table.revisionSha256] }),
  unique("valuation_product_entry_one_successor").on(table.quarter, table.parentSha256),
  foreignKey({ columns: [table.quarter, table.parentSha256], foreignColumns: [table.quarter, table.revisionSha256],
    name: "valuation_product_entry_parent" }),
  check("valuation_product_entry_scope", sql`${table.quarter} ~ '^[0-9]{4}q[1-4]$' AND
    ${table.decisionSha256} ~ '^[a-f0-9]{64}$' AND ${table.originalEntrySha256} ~ '^[a-f0-9]{64}$'`),
  check("valuation_product_entry_parent_format", sql`${table.parentSha256} IS NULL OR
    (${table.parentSha256} ~ '^[a-f0-9]{64}$' AND ${table.parentSha256} <> ${table.revisionSha256})`),
  check("valuation_product_entry_size", sql`octet_length(${table.payload}) BETWEEN 1 AND 16777216
    AND cardinality(${table.sourceSha256s}) BETWEEN 4 AND 10000`),
  check("valuation_product_entry_digest", sql`${table.revisionSha256} = encode(sha256(${table.payload}), 'hex')`),
  uniqueIndex("valuation_product_entry_one_root_idx").on(table.quarter).where(sql`${table.parentSha256} IS NULL`),
]);

export const valuationResearchSplitSnapshots = pgTable("valuation_research_split_snapshots", {
  revision: text("revision").primaryKey(),
  csvSha256: text("csv_sha256").notNull().references(() => valuationResearchSourceObjects.sourceSha256),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  receipt: researchPreparationBytes("receipt").notNull(),
  receiptSha256: text("receipt_sha256").notNull(),
}, (table) => [
  index("valuation_research_split_observed_idx").on(table.observedAt.desc(), table.revision),
  check("valuation_research_split_revision", sql`${table.revision} ~ '^[0-9a-v]{32}$'`),
  check("valuation_research_split_receipt", sql`octet_length(${table.receipt}) <= 16384
    AND ${table.receiptSha256} = encode(sha256(${table.receipt}), 'hex')`),
]);

export const valuationResearchHostedPreparations = pgTable("valuation_research_hosted_preparations", {
  quarter: text("quarter").primaryKey(),
  payloadSha256: text("payload_sha256").notNull(),
  payload: researchPreparationBytes("payload").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check("valuation_research_hosted_preparation_quarter", sql`${table.quarter} ~ '^[0-9]{4}q[1-4]$'`),
  check("valuation_research_hosted_preparation_size", sql`octet_length(${table.payload}) between 1 and 67108864`),
  check("valuation_research_hosted_preparation_digest",
    sql`${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
]);

export const valuationResearchRegularPreparations = pgTable("valuation_research_regular_preparations", {
  quarter: text("quarter").primaryKey(),
  payloadSha256: text("payload_sha256").notNull(),
  payload: researchPreparationBytes("payload").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check("valuation_research_regular_preparations_quarter_check", sql`${table.quarter} ~ '^[0-9]{4}q[1-4]$'`),
  check("valuation_research_regular_preparations_payload_check", sql`octet_length(${table.payload}) between 1 and 67108864`),
  check("valuation_research_regular_preparation_digest", sql`${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
]);

export const valuationResearchPreparationSelections = pgTable("valuation_research_preparation_selections", {
  quarter: text("quarter").primaryKey(),
  basis: text("basis").notNull(),
  payloadSha256: text("payload_sha256").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check("valuation_research_preparation_selections_quarter_check", sql`${table.quarter} ~ '^[0-9]{4}q[1-4]$'`),
  check("valuation_research_preparation_selections_basis_check", sql`${table.basis} in ('early-backup', 'regular')`),
  check("valuation_research_preparation_selections_payload_sha256_check", sql`${table.payloadSha256} ~ '^[a-f0-9]{64}$'`),
]);

export const valuationResearchMonthlyBackups = pgTable("valuation_research_monthly_backups", {
  kind: text("kind").notNull(),
  month: text("month").notNull(),
  selectionSha256: text("selection_sha256").notNull(),
  payloadSha256: text("payload_sha256").notNull(),
  payload: researchPreparationBytes("payload").notNull(),
  benchmark: boolean("benchmark").notNull(),
  holdingReceipts: integer("holding_receipts").notNull(),
  holdingAttempts: jsonb("holding_attempts"),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.kind, table.month, table.selectionSha256] }),
  check("valuation_research_monthly_kind", sql`${table.kind} in ('registered', 'rehearsal')`),
  check("valuation_research_monthly_month", sql`${table.month} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  check("valuation_research_monthly_selection", sql`${table.selectionSha256} ~ '^[a-f0-9]{64}$'`),
  check("valuation_research_monthly_holding_count", sql`${table.holdingReceipts} between 0 and 10000`),
  check("valuation_research_monthly_size", sql`octet_length(${table.payload}) between 1 and 16777216`),
  check("valuation_research_monthly_digest", sql`${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
]);

export const valuationResearchSecAttempts = pgTable("valuation_research_sec_attempts", {
  attemptId: uuid("attempt_id").notNull(), phase: text("phase").notNull(), parentPhase: text("parent_phase"),
  series: text("series").notNull(), quarter: text("quarter").notNull(), entrySha256: text("entry_sha256").notNull(),
  horizon: integer("horizon").notNull(), startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }), status: text("status").notNull(),
  payloadSha256: text("payload_sha256").notNull(), payload: researchPreparationBytes("payload").notNull(),
  sourceSha256s: text("source_sha256s").array().notNull(), recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.attemptId, table.phase] }),
  foreignKey({ columns: [table.attemptId, table.parentPhase], foreignColumns: [table.attemptId, table.phase], name: "valuation_sec_attempt_start" }),
  check("valuation_sec_attempt_scope", sql`${table.series} in ('product','public') and ${table.quarter} ~ '^[0-9]{4}q[1-4]$' and
    ${table.entrySha256} ~ '^[a-f0-9]{64}$' and ${table.horizon} in (1,3,5)`),
  check("valuation_sec_attempt_phase", sql`(${table.phase} = 'started' and ${table.parentPhase} is null and ${table.completedAt} is null
    and ${table.status} = 'started') or (${table.phase} = 'finished' and ${table.parentPhase} is not null and ${table.parentPhase} = 'started' and ${table.completedAt} is not null
    and ${table.completedAt} >= ${table.startedAt} and ${table.status} in ('checkpoint-appended','partial','no-new-comparable-public-filings',
      'source-unavailable','failed','no-remaining-public-filing-targets'))`),
  check("valuation_sec_attempt_size", sql`octet_length(${table.payload}) between 1 and 65536 and cardinality(${table.sourceSha256s}) <= 10000`),
  check("valuation_sec_attempt_digest", sql`${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
  index("valuation_sec_attempt_history_idx").on(table.series, table.quarter, table.entrySha256, table.horizon, table.startedAt)
    .where(sql`${table.phase} = 'started'`),
]);

export const valuationResearchPublicCheckpoints = pgTable("valuation_research_public_checkpoints", {
  quarter: text("quarter").notNull(),
  entrySha256: text("entry_sha256").notNull(),
  horizon: integer("horizon").notNull(),
  evidenceSha256: text("evidence_sha256").notNull(),
  parentSha256: text("parent_sha256"),
  payloadSha256: text("payload_sha256").notNull(),
  payload: researchPreparationBytes("payload").notNull(),
  sourceSha256s: text("source_sha256s").array().notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.quarter, table.entrySha256, table.horizon, table.evidenceSha256] }),
  unique("valuation_public_checkpoint_successor").on(table.quarter, table.entrySha256, table.horizon, table.parentSha256),
  foreignKey({ columns: [table.quarter, table.entrySha256, table.horizon, table.parentSha256],
    foreignColumns: [table.quarter, table.entrySha256, table.horizon, table.evidenceSha256], name: "valuation_public_checkpoint_parent" }),
  check("valuation_public_checkpoint_scope", sql`${table.quarter} ~ '^[0-9]{4}q[1-4]$' and
    ${table.entrySha256} ~ '^[a-f0-9]{64}$' and ${table.horizon} in (1, 3, 5, 7) and ${table.evidenceSha256} ~ '^[a-f0-9]{64}$'`),
  check("valuation_public_checkpoint_parent_format", sql`${table.parentSha256} is null or
    (${table.parentSha256} ~ '^[a-f0-9]{64}$' and ${table.parentSha256} <> ${table.evidenceSha256})`),
  check("valuation_public_checkpoint_size", sql`octet_length(${table.payload}) between 1 and 16777216`),
  check("valuation_public_checkpoint_digest", sql`${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
  uniqueIndex("valuation_public_checkpoint_one_root_idx").on(table.quarter, table.entrySha256, table.horizon)
    .where(sql`${table.parentSha256} is null`),
]);

export const valuationResearchPublicReviews = pgTable("valuation_research_public_reviews", {
  quarter: text("quarter").notNull(),
  payloadSha256: text("payload_sha256").notNull(),
  parentSha256: text("parent_sha256"),
  payload: researchPreparationBytes("payload").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.quarter, table.payloadSha256], name: "valuation_research_public_reviews_pkey" }),
  unique("valuation_research_public_review_one_successor").on(table.quarter, table.parentSha256),
  foreignKey({ columns: [table.quarter, table.parentSha256], foreignColumns: [table.quarter, table.payloadSha256],
    name: "valuation_research_public_review_parent" }),
  check("valuation_research_public_review_quarter", sql`${table.quarter} ~ '^[0-9]{4}q[1-4]$'`),
  check("valuation_research_public_review_parent_format", sql`${table.parentSha256} is null or
    (${table.parentSha256} ~ '^[a-f0-9]{64}$' and ${table.parentSha256} <> ${table.payloadSha256})`),
  check("valuation_research_public_review_size", sql`octet_length(${table.payload}) between 1 and 16777216`),
  check("valuation_research_public_review_digest", sql`${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
  uniqueIndex("valuation_research_public_review_one_root_idx").on(table.quarter).where(sql`${table.parentSha256} is null`),
]);

export const valuationResearchProductReviews = pgTable("valuation_research_product_reviews", {
  quarter: text("quarter").notNull(),
  payloadSha256: text("payload_sha256").notNull(),
  parentSha256: text("parent_sha256"),
  payload: researchPreparationBytes("payload").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.quarter, table.payloadSha256], name: "valuation_research_product_reviews_pkey" }),
  unique("valuation_research_product_review_one_successor").on(table.quarter, table.parentSha256),
  foreignKey({ columns: [table.quarter, table.parentSha256], foreignColumns: [table.quarter, table.payloadSha256],
    name: "valuation_research_product_review_parent" }),
  check("valuation_research_product_review_quarter", sql`${table.quarter} ~ '^[0-9]{4}q[1-4]$'`),
  check("valuation_research_product_review_parent_format", sql`${table.parentSha256} is null or
    (${table.parentSha256} ~ '^[a-f0-9]{64}$' and ${table.parentSha256} <> ${table.payloadSha256})`),
  check("valuation_research_product_review_size", sql`octet_length(${table.payload}) between 1 and 16777216`),
  check("valuation_research_product_review_digest", sql`${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
  uniqueIndex("valuation_research_product_review_one_root_idx").on(table.quarter).where(sql`${table.parentSha256} is null`),
]);

export const valuationResearchPublicCapture = pgTable("valuation_research_public_capture", {
  quarter: text("quarter").notNull(),
  sequence: integer("sequence").notNull(),
  kind: text("kind").notNull(),
  parentSha256: text("parent_sha256"),
  baselineSha256: text("baseline_sha256").notNull(),
  manifestSha256: text("manifest_sha256").notNull(),
  payloadSha256: text("payload_sha256").notNull(),
  payload: researchPreparationBytes("payload").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.quarter, table.sequence], name: "valuation_research_public_capture_pkey" }),
  unique("valuation_research_public_capture_digest_unique").on(table.quarter, table.payloadSha256),
  unique("valuation_research_public_capture_parent_unique").on(table.quarter, table.parentSha256),
  foreignKey({ columns: [table.quarter, table.parentSha256], foreignColumns: [table.quarter, table.payloadSha256],
    name: "valuation_research_public_capture_parent" }),
  check("valuation_research_public_capture_quarter", sql`${table.quarter} ~ '^[0-9]{4}q[1-4]$'`),
  check("valuation_research_public_capture_stage", sql`(${table.sequence} = 0 and ${table.parentSha256} is null
    and ${table.kind} in ('decision-attempt', 'decision')) or (${table.sequence} > 0 and ${table.parentSha256} is not null
    and ${table.kind} in ('decision-attempt', 'decision', 'entry'))`),
  check("valuation_research_public_capture_parent_format", sql`${table.baselineSha256} ~ '^[a-f0-9]{64}$'
    and ${table.manifestSha256} ~ '^[a-f0-9]{64}$' and (${table.parentSha256} is null
      or (${table.parentSha256} ~ '^[a-f0-9]{64}$' and ${table.parentSha256} <> ${table.payloadSha256}))`),
  check("valuation_research_public_capture_size", sql`octet_length(${table.payload}) between 1 and 134217728`),
  check("valuation_research_public_capture_digest", sql`${table.payloadSha256} = encode(sha256(${table.payload}), 'hex')`),
  uniqueIndex("valuation_research_public_capture_one_decision_idx").on(table.quarter).where(sql`${table.kind} = 'decision'`),
]);

export const valuationResearchDelistingIndexes = pgTable("valuation_research_delisting_indexes", {
  indexDate: date("index_date").notNull(),
  sourceSha256: text("source_sha256").notNull(),
  notices: jsonb("notices").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.indexDate, table.sourceSha256] }),
  check("valuation_research_delisting_index_evidence",
    sql`${table.sourceSha256} ~ '^[a-f0-9]{64}$' and jsonb_typeof(${table.notices}) = 'array'`),
]);

export const valuationResearchDelistingIndexSources = pgTable("valuation_research_delisting_index_sources", {
  indexDate: date("index_date").notNull(),
  sourceSha256: text("source_sha256").notNull(),
  noticesSha256: text("notices_sha256").notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.indexDate, table.sourceSha256] }),
  check("valuation_research_delisting_index_sources_notices_sha256_check", sql`${table.noticesSha256} ~ '^[a-f0-9]{64}$'`),
  foreignKey({ name: "valuation_delisting_source_object_fk", columns: [table.sourceSha256],
    foreignColumns: [valuationResearchSourceObjects.sourceSha256] }),
  foreignKey({ name: "valuation_delisting_index_fk", columns: [table.indexDate, table.sourceSha256],
    foreignColumns: [valuationResearchDelistingIndexes.indexDate, valuationResearchDelistingIndexes.sourceSha256] }),
]);
