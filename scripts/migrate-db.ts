import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { neon } from "@neondatabase/serverless";

function productionDatabaseUrl() {
  const directory = mkdtempSync(join(tmpdir(), "amber-migration-"));
  const envFile = join(directory, "production.env");
  try {
    execFileSync("vercel", [
      "env", "pull", envFile, "--environment=production", "--project=amber",
      "--scope=talyen-s-projects", "--yes", "--non-interactive",
    ], { stdio: ["ignore", "ignore", "inherit"] });
    return parseEnv(readFileSync(envFile, "utf8")).DATABASE_URL;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function migrate() {
  const url = process.argv.includes("--production") ? productionDatabaseUrl() : process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required to apply Amber's migrations.");

  const sql = neon(url);
  const arenaIndexMigration = readFileSync(
    new URL("../drizzle/0001_arena_open_user_period.sql", import.meta.url),
    "utf8"
  );
  const filingDiffMigration = readFileSync(
    new URL("../drizzle/0002_filing_diff_no_changes.sql", import.meta.url),
    "utf8"
  );

  await sql.transaction([
    sql`set local lock_timeout = '5s'`,
    sql`set local statement_timeout = '20s'`,
    sql.query(arenaIndexMigration),
    sql.query(filingDiffMigration),
    sql.query(readFileSync(new URL("../drizzle/0003_arena_handle_ownership.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0004_filing_alert_confirmation.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0005_user_valuation_presets.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0006_valuation_preset_notes.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0007_sector_financial_inputs.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0008_dividends_paid.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0009_alert_preferences_and_digest.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0010_saved_screens_portfolios_public_theses.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0011_valuation_alerts.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0012_company_quote_date.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0013_valuation_thesis_history.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0014_weekly_digest_subscribers.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0015_valuation_save_receipts.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0016_public_api_rate_windows.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0017_sunday_signal.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0018_distribution_counts.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0019_valuation_business_facts.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0020_valuation_research_archives.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0021_valuation_research_checkpoint_stages.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0022_valuation_research_quote_batches.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0023_valuation_research_source_objects.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0024_valuation_research_delisting_indexes.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0025_valuation_research_close_preparation.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0026_valuation_research_hosted_preparations.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0027_valuation_research_public_capture.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0028_valuation_research_monthly_backups.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0030_valuation_research_holding_attempts.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0032_valuation_research_split_snapshots.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0033_valuation_research_public_checkpoints.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0034_valuation_research_public_reviews.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0035_valuation_research_sec_attempts.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0036_valuation_research_partial_quotes.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0037_valuation_research_product_entries.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0038_valuation_research_regular_preparations.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0039_valuation_research_product_reviews.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0040_valuation_delisting_index_sources.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0041_search_index_snapshots.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0042_repair_listed_share_units.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0043_query_performance_indexes.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0044_api_usage_counts.sql", import.meta.url), "utf8")),
    sql.query(readFileSync(new URL("../drizzle/0045_preferred_equity.sql", import.meta.url), "utf8")),
  ]);

  const [index] = await sql`
    select i.indisvalid and i.indisready and i.indisunique and i.indnkeyatts = 2 as enforced,
      pg_get_indexdef(i.indexrelid, 1, true) as user_key,
      pg_get_indexdef(i.indexrelid, 2, true) as period_key,
      pg_get_expr(i.indpred, i.indrelid, true) as predicate
    from pg_index i
    where i.indexrelid = to_regclass('public.arena_open_user_period_idx')
      and i.indrelid = 'public.arena_portfolios'::regclass
  `;
  const periodKey = [
    "COALESCE(period_key, (lpad(EXTRACT(year FROM (locked_at AT TIME ZONE 'UTC'::text))",
    "::integer::text, 4, '0'::text) || '-'::text) || lpad(EXTRACT(month FROM ",
    "(locked_at AT TIME ZONE 'UTC'::text))::integer::text, 2, '0'::text))",
  ].join("");
  if (!index?.enforced || index.user_key !== "user_id" || index.period_key !== periodKey ||
      index.predicate !== "is_bot = 0 AND final_return_pct IS NULL") {
    throw new Error("Could not verify the Arena open-entry uniqueness index.");
  }
  console.log("[amber-migrate] Verified arena_open_user_period_idx.");

  const [filingDiffTable] = await sql`
    select
      exists (
        select 1 from pg_constraint
        where conrelid = to_regclass('public.filing_diff_no_changes')
          and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (ticker, accession_number)'
      ) as primary_key,
      exists (
        select 1 from pg_constraint
        where conrelid = to_regclass('public.filing_diff_no_changes')
          and contype = 'f' and convalidated and confdeltype = 'c'
          and confrelid = 'public.companies'::regclass
          and pg_get_constraintdef(oid) like 'FOREIGN KEY (ticker) REFERENCES %companies(ticker) ON DELETE CASCADE'
      ) as company_reference
  `;
  if (!filingDiffTable?.primary_key || !filingDiffTable.company_reference) {
    throw new Error("Could not verify the filing_diff_no_changes table.");
  }
  console.log("[amber-migrate] Verified filing_diff_no_changes.");

  const [handleOwnership] = await sql`
    select count(*)::int as enforced
    from pg_trigger
    where tgfoid = to_regprocedure('public.enforce_arena_handle_owner()')
      and tgdeferrable and tginitdeferred and tgenabled = 'O'
      and (
        (tgrelid = 'public."user"'::regclass and tgname = 'amber_user_handle_owner')
        or (tgrelid = 'public.arena_portfolios'::regclass and tgname = 'amber_portfolio_handle_owner')
      )
  `;
  if (handleOwnership?.enforced !== 2) throw new Error("Could not verify the Arena handle constraints.");
  console.log("[amber-migrate] Verified Arena handle ownership.");

  const [alertSchema] = await sql`
    select
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'alert_subscriptions' and (
          (column_name = 'unsubscribe_token' and udt_name = 'uuid'
            and is_nullable = 'NO' and column_default like '%gen_random_uuid()%')
          or (column_name in ('confirmation_expires_at', 'delivery_started_at') and udt_name = 'timestamptz')
          or (column_name = 'delivery_accession' and udt_name = 'text')
        )) as columns,
      exists (select 1 from pg_index
        where indexrelid = to_regclass('public.alert_unsubscribe_token_idx')
          and indrelid = 'public.alert_subscriptions'::regclass and indisunique and indisvalid
          and indpred is null and indnkeyatts = 1
          and pg_get_indexdef(indexrelid, 1, true) = 'unsubscribe_token'
      ) as unique_token
  `;
  if (alertSchema?.columns !== 4 || !alertSchema.unique_token) {
    throw new Error("Could not verify the filing alert confirmation and delivery schema.");
  }
  console.log("[amber-migrate] Verified filing alert confirmation and delivery.");

  const [presetSchema] = await sql`
    select
      to_regclass('public.user_valuation_presets') is not null as table_exists,
      exists (
        select 1 from information_schema.columns
        where table_schema = 'public'
          and table_name = 'user_valuation_presets'
          and column_name = 'thesis_note'
          and udt_name = 'text'
      ) as has_thesis_note,
      exists (
        select 1 from pg_index
        where indexrelid = to_regclass('public.user_valuation_presets_user_ticker_idx')
          and indrelid = 'public.user_valuation_presets'::regclass
          and indisunique and indisvalid and indnkeyatts = 2
      ) as unique_user_ticker
  `;
  if (!presetSchema?.table_exists || !presetSchema.has_thesis_note || !presetSchema.unique_user_ticker) {
    throw new Error("Could not verify the user_valuation_presets schema.");
  }
  console.log("[amber-migrate] Verified user_valuation_presets.");

  const [quoteSchema] = await sql`
    select exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'companies'
        and column_name = 'price_as_of' and data_type = 'date'
    ) as has_close_date
  `;
  if (!quoteSchema?.has_close_date) throw new Error("Could not verify the company quote date.");
  console.log("[amber-migrate] Verified company quote dates.");

  const [sectorSchema] = await sql`
    select count(*)::int as columns
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'annual_financials'
      and column_name in ('depreciation_amortization', 'goodwill_intangibles', 'dividends_paid',
        'preferred_equity', 'preferred_dividends')
      and udt_name = 'float8'
  `;
  if (sectorSchema?.columns !== 5) {
    throw new Error("Could not verify annual_financials sector and dividend columns.");
  }
  console.log("[amber-migrate] Verified annual_financials sector and dividend inputs.");

  const [featureSchema] = await sql`
    select
      to_regclass('public.user_alert_preferences') is not null as has_alert_prefs,
      to_regclass('public.user_saved_screens') is not null as has_saved_screens,
      to_regclass('public.user_portfolios') is not null as has_user_portfolios,
      exists (
        select 1 from information_schema.columns
        where table_schema = 'public'
          and table_name = 'user_valuation_presets'
          and column_name = 'is_public'
          and udt_name = 'bool'
      ) as has_public_theses,
      exists (
        select 1 from information_schema.columns
        where table_schema = 'public'
          and table_name = 'user_alert_preferences'
          and column_name = 'valuation_irr_threshold'
          and udt_name = 'float8'
      ) as has_valuation_alerts,
      exists (
        select 1 from information_schema.columns
        where table_schema = 'public'
          and table_name = 'user_valuation_presets'
          and column_name = 'last_valuation_alert_at'
          and udt_name = 'timestamptz'
      ) as has_valuation_alert_cooldown
  `;
  if (
    !featureSchema?.has_alert_prefs ||
    !featureSchema.has_saved_screens ||
    !featureSchema.has_user_portfolios ||
    !featureSchema.has_public_theses ||
    !featureSchema.has_valuation_alerts ||
    !featureSchema.has_valuation_alert_cooldown
  ) {
    throw new Error("Could not verify alert preferences, saved screens, portfolios, public theses, and valuation alerts schema.");
  }
  console.log("[amber-migrate] Verified alert preferences, saved screens, portfolios, public theses, and valuation alerts.");

  const [historySchema] = await sql`
    select
      to_regclass('public.user_valuation_history') is not null as has_history_table,
      to_regclass('public.user_valuation_history_user_ticker_created_idx') is not null as has_history_idx
  `;
  if (!historySchema?.has_history_table || !historySchema.has_history_idx) {
    throw new Error("Could not verify the user_valuation_history schema.");
  }
  console.log("[amber-migrate] Verified user_valuation_history.");

  const [digestSchema] = await sql`
    select
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'weekly_digest_subscribers' and (
          (column_name = 'id' and udt_name = 'text' and is_nullable = 'NO')
          or (column_name = 'email' and udt_name = 'text' and is_nullable = 'NO')
          or (column_name = 'unsubscribe_token' and udt_name = 'uuid' and is_nullable = 'NO'
            and column_default like '%gen_random_uuid()%')
          or (column_name = 'is_active' and udt_name = 'bool' and is_nullable = 'NO' and column_default = 'true')
          or (column_name = 'last_sent_at' and udt_name = 'timestamptz')
          or (column_name = 'created_at' and udt_name = 'timestamptz' and is_nullable = 'NO')
        )) as columns,
      (select count(*)::int from pg_index
        where indrelid = to_regclass('public.weekly_digest_subscribers')
          and indisunique and indisvalid and indisready and indpred is null and indnkeyatts = 1
          and ((indexrelid = to_regclass('public.weekly_digest_email_idx') and pg_get_indexdef(indexrelid, 1, true) = 'email')
            or (indexrelid = to_regclass('public.weekly_digest_unsub_token_idx') and pg_get_indexdef(indexrelid, 1, true) = 'unsubscribe_token'))
      ) as unique_indexes
  `;
  if (digestSchema?.columns !== 6 || digestSchema.unique_indexes !== 2) {
    throw new Error("Could not verify weekly digest subscribers and unique indexes.");
  }
  console.log("[amber-migrate] Verified weekly digest subscribers.");

  const [saveSchema] = await sql`
    select exists (
      select 1 from pg_constraint
      where conrelid = to_regclass('public.user_valuation_saves') and contype = 'p' and convalidated
        and pg_get_constraintdef(oid) = 'PRIMARY KEY (id)'
    ) as primary_key,
    (select count(*)::int from pg_constraint
      where conrelid = to_regclass('public.user_valuation_saves') and contype = 'f' and convalidated
        and confdeltype = 'c' and (
          (confrelid = to_regclass('public."user"') and pg_get_constraintdef(oid) like 'FOREIGN KEY (user_id) REFERENCES %')
          or (confrelid = to_regclass('public.companies') and pg_get_constraintdef(oid) like 'FOREIGN KEY (ticker) REFERENCES %')
        )) as ownership_references
  `;
  if (!saveSchema?.primary_key || saveSchema.ownership_references !== 2) {
    throw new Error("Could not verify valuation save receipts.");
  }
  console.log("[amber-migrate] Verified valuation save receipts.");

  const [rateSchema] = await sql`
    select
      exists (
        select 1 from pg_constraint
        where conrelid = to_regclass('public.api_rate_windows')
          and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (window_start, client_key)'
      ) as primary_key,
      exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = 'api_rate_windows'
          and column_name = 'used' and udt_name = 'int4' and is_nullable = 'NO'
      ) as count_column
  `;
  if (!rateSchema?.primary_key || !rateSchema.count_column) {
    throw new Error("Could not verify the public API quota counters.");
  }
  console.log("[amber-migrate] Verified public API quota counters.");

  const [launchSchema] = await sql`
    select
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'weekly_digest_subscribers' and (
          (column_name in ('confirmation_expires_at', 'confirmed_at') and udt_name = 'timestamptz')
          or (column_name = 'confirmation_token' and udt_name = 'uuid')
        )) as confirmed_columns,
      exists (select 1 from pg_index where indexrelid = to_regclass('public.weekly_digest_confirmation_idx')
        and indisunique and indisvalid and indnkeyatts = 1
        and pg_get_indexdef(indexrelid, 1, true) = 'confirmation_token') as confirmation_index,
      (select count(*)::int from pg_constraint where contype = 'p' and convalidated and (
        (conrelid = to_regclass('public.weekly_digest_issues') and pg_get_constraintdef(oid) = 'PRIMARY KEY (issue_date)')
        or (conrelid = to_regclass('public.weekly_digest_deliveries') and pg_get_constraintdef(oid) = 'PRIMARY KEY (issue_date, subscriber_id)')
        or (conrelid = to_regclass('public.distribution_counts') and pg_get_constraintdef(oid) = 'PRIMARY KEY (day, route_group, event, source_group)')
      )) as primary_keys,
      (select count(*)::int from pg_constraint where conrelid = to_regclass('public.weekly_digest_deliveries')
        and contype = 'f' and convalidated and confdeltype = 'c'
        and confrelid in (to_regclass('public.weekly_digest_issues'), to_regclass('public.weekly_digest_subscribers'))
      ) as delivery_references
  `;
  if (launchSchema?.confirmed_columns !== 3 || !launchSchema.confirmation_index ||
      launchSchema.primary_keys !== 3 || launchSchema.delivery_references !== 2) {
    throw new Error("Could not verify Sunday Signal and distribution reporting schema.");
  }
  console.log("[amber-migrate] Verified Sunday Signal and distribution reporting.");

  const [businessFactsColumn] = await sql`
    select data_type, is_nullable from information_schema.columns
    where table_schema = 'public' and table_name = 'companies' and column_name = 'business_facts'
  `;
  if (businessFactsColumn?.data_type !== "jsonb" || businessFactsColumn?.is_nullable !== "YES") {
    throw new Error("Could not verify company valuation business facts.");
  }
  console.log("[amber-migrate] Verified company valuation business facts.");

  const [researchArchive] = await sql`
    select
      exists (
        select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_archives') and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (cohort_key, stage)'
      ) as stage_identity,
      exists (
        select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_archives') and contype = 'c' and convalidated
          and conname = 'valuation_research_archive_digest'
          and pg_get_constraintdef(oid) like '%sha256(decode(payload_base64%'
      ) as payload_digest,
      exists (
        select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_archives') and contype = 'c' and convalidated
          and conname = 'valuation_research_archive_stage'
          and pg_get_constraintdef(oid) like '%checkpoint-%' and pg_get_constraintdef(oid) like '%monitor%'
          and pg_get_constraintdef(oid) like '%prepared-close%'
      ) as checkpoint_stages,
      exists (
        select 1 from pg_index
        where indexrelid = to_regclass('public.valuation_research_single_checkpoint_successor_idx')
          and indisunique and indisvalid and indnkeyatts = 3
          and pg_get_indexdef(indexrelid, 3, true) = 'parent_checkpoint'
      ) as linear_checkpoints
  `;
  if (!researchArchive?.stage_identity || !researchArchive.payload_digest || !researchArchive.checkpoint_stages ||
      !researchArchive.linear_checkpoints) {
    throw new Error("Could not verify the dated valuation research archive and its payload digest.");
  }
  console.log("[amber-migrate] Verified valuation research archives.");

  const [quoteArchive] = await sql`
    select
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_quote_batches') and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (session_date)') as session_identity,
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_quote_batches') and contype = 'c' and convalidated
          and conname = 'valuation_research_quote_batch_nonempty'
          and pg_get_constraintdef(oid) like '%jsonb_array_length(quotes) > 0%') as nonempty_payload,
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'valuation_research_quote_batches' and is_nullable = 'NO'
          and ((column_name = 'session_date' and udt_name = 'date')
            or (column_name = 'observed_at' and udt_name = 'timestamptz')
            or (column_name = 'quotes' and udt_name = 'jsonb'))) as required_columns
  `;
  if (!quoteArchive?.session_identity || !quoteArchive.nonempty_payload || quoteArchive.required_columns !== 3) {
    throw new Error("Could not verify the completed valuation research quote batches.");
  }
  console.log("[amber-migrate] Verified completed valuation research quote batches.");

  const [sourceArchive] = await sql`
    select
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_source_objects') and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (source_sha256)') as source_identity,
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_source_objects') and contype = 'c' and convalidated
          and conname = 'valuation_research_source_digest'
          and pg_get_constraintdef(oid) like '%sha256(decode(gzip_base64%') as payload_digest,
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'valuation_research_source_objects' and is_nullable = 'NO'
          and data_type = 'text' and column_name in ('source_sha256', 'gzip_sha256', 'gzip_base64')) as required_columns
  `;
  if (!sourceArchive?.source_identity || !sourceArchive.payload_digest || sourceArchive.required_columns !== 3) {
    throw new Error("Could not verify the valuation research source objects.");
  }
  console.log("[amber-migrate] Verified valuation research source objects.");

  const [hostedPreparations] = await sql`
    select
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_hosted_preparations') and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (quarter)') as quarter_identity,
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_hosted_preparations') and contype = 'c' and convalidated
          and conname = 'valuation_research_hosted_preparation_quarter'
          and pg_get_constraintdef(oid) like '%quarter ~%[0-9]{4}q[1-4]%') as quarter_format,
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_hosted_preparations') and contype = 'c' and convalidated
          and conname = 'valuation_research_hosted_preparation_size'
          and pg_get_constraintdef(oid) like '%octet_length(payload) >= 1%'
          and pg_get_constraintdef(oid) like '%octet_length(payload) <= 67108864%') as payload_size,
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_hosted_preparations') and contype = 'c' and convalidated
          and conname = 'valuation_research_hosted_preparation_digest'
          and pg_get_constraintdef(oid) like '%payload_sha256 = encode(sha256(payload)%') as payload_digest,
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'valuation_research_hosted_preparations' and is_nullable = 'NO'
          and ((column_name in ('quarter', 'payload_sha256') and udt_name = 'text')
            or (column_name = 'payload' and udt_name = 'bytea')
            or (column_name = 'recorded_at' and udt_name = 'timestamptz'))) as required_columns
  `;
  if (!hostedPreparations?.quarter_identity || !hostedPreparations.quarter_format ||
      !hostedPreparations.payload_size || !hostedPreparations.payload_digest ||
      hostedPreparations.required_columns !== 4) {
    throw new Error("Could not verify hosted valuation research preparations.");
  }
  console.log("[amber-migrate] Verified hosted valuation research preparations.");

  const [regularPreparation] = await sql`
    select to_regclass('public.valuation_research_regular_preparations') is not null as storage,
      to_regclass('public.valuation_research_preparation_selections') is not null as selection,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_regular_preparations')
        and conname = 'valuation_research_regular_preparation_digest' and convalidated
        and pg_get_constraintdef(oid) like '%payload_sha256 = encode(sha256(payload)%') as digest,
      (select count(*)::int from pg_constraint where conrelid in
        (to_regclass('public.valuation_research_regular_preparations'), to_regclass('public.valuation_research_preparation_selections'))
        and contype = 'p' and convalidated) as identities,
      (select count(*)::int from information_schema.columns where table_schema = 'public' and is_nullable = 'NO'
        and ((table_name = 'valuation_research_regular_preparations' and column_name in ('quarter', 'payload_sha256', 'payload', 'recorded_at'))
          or (table_name = 'valuation_research_preparation_selections' and column_name in ('quarter', 'basis', 'payload_sha256', 'recorded_at')))) as required_columns
  `;
  if (!regularPreparation?.storage || !regularPreparation.selection || !regularPreparation.digest || regularPreparation.identities !== 2 ||
      regularPreparation.required_columns !== 8) {
    throw new Error("Could not verify regular public preparations and selections.");
  }

  const [publicCapture] = await sql`
    select
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_public_capture') and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (quarter, sequence)') as sequence_identity,
      (select count(*)::int from pg_constraint
        where conrelid = to_regclass('public.valuation_research_public_capture') and contype = 'u' and convalidated
          and ((conname = 'valuation_research_public_capture_digest_unique'
              and pg_get_constraintdef(oid) = 'UNIQUE (quarter, payload_sha256)')
            or (conname = 'valuation_research_public_capture_parent_unique'
              and pg_get_constraintdef(oid) = 'UNIQUE (quarter, parent_sha256)'))) as lineage_keys,
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_public_capture') and contype = 'f' and convalidated
          and conname = 'valuation_research_public_capture_parent'
          and confrelid = to_regclass('public.valuation_research_public_capture')
          and pg_get_constraintdef(oid) like 'FOREIGN KEY (quarter, parent_sha256)%') as parent_reference,
      exists (select 1 from pg_index
        where indexrelid = to_regclass('public.valuation_research_public_capture_one_decision_idx')
          and indisunique and indisvalid
          and pg_get_expr(indpred, indrelid) like '%decision%') as single_decision,
      (select count(*)::int from pg_constraint
        where conrelid = to_regclass('public.valuation_research_public_capture') and contype = 'c' and convalidated
          and conname in ('valuation_research_public_capture_quarter', 'valuation_research_public_capture_stage',
            'valuation_research_public_capture_parent_format', 'valuation_research_public_capture_size',
            'valuation_research_public_capture_digest')) as integrity_checks,
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'valuation_research_public_capture' and is_nullable = 'NO'
          and ((column_name in ('quarter', 'kind', 'baseline_sha256', 'manifest_sha256', 'payload_sha256') and udt_name = 'text')
            or (column_name = 'sequence' and udt_name = 'int4')
            or (column_name = 'payload' and udt_name = 'bytea')
            or (column_name = 'recorded_at' and udt_name = 'timestamptz'))) as required_columns
  `;
  if (!publicCapture?.sequence_identity || publicCapture.lineage_keys !== 2 || !publicCapture.parent_reference ||
      !publicCapture.single_decision || publicCapture.integrity_checks !== 5 || publicCapture.required_columns !== 8) {
    throw new Error("Could not verify the public valuation capture lineage.");
  }
  console.log("[amber-migrate] Verified public valuation capture lineage.");

  const [monthlyBackups] = await sql`
    select
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_monthly_backups')
        and contype = 'p' and convalidated and pg_get_constraintdef(oid) = 'PRIMARY KEY (kind, month, selection_sha256)') as identity,
      (select count(*)::int from pg_constraint where conrelid = to_regclass('public.valuation_research_monthly_backups')
        and contype = 'c' and convalidated and conname in ('valuation_research_monthly_kind',
          'valuation_research_monthly_month', 'valuation_research_monthly_selection',
          'valuation_research_monthly_size', 'valuation_research_monthly_digest', 'valuation_research_monthly_holding_count')) as integrity_checks,
      (select count(*)::int from information_schema.columns where table_schema = 'public'
        and table_name = 'valuation_research_monthly_backups' and is_nullable = 'NO'
        and ((column_name in ('kind', 'month', 'selection_sha256', 'payload_sha256') and udt_name = 'text')
          or (column_name = 'payload' and udt_name = 'bytea')
          or (column_name = 'benchmark' and udt_name = 'bool')
          or (column_name = 'holding_receipts' and udt_name = 'int4')
          or (column_name = 'recorded_at' and udt_name = 'timestamptz'))) as required_columns
  `;
  if (!monthlyBackups?.identity || monthlyBackups.integrity_checks !== 6 || monthlyBackups.required_columns !== 8) {
    throw new Error("Could not verify hosted monthly valuation backups.");
  }
  console.log("[amber-migrate] Verified hosted monthly valuation backups.");

  const [holdingAttempts] = await sql`
    select exists (select 1 from information_schema.columns where table_schema = 'public'
      and table_name = 'valuation_research_monthly_backups'
      and column_name = 'holding_attempts' and udt_name = 'jsonb') as present
  `;
  if (!holdingAttempts?.present) throw new Error("Could not verify the hosted holding attempt index.");
  console.log("[amber-migrate] Verified hosted holding attempts.");

  const [partialQuotes] = await sql`
    select exists (select 1 from pg_constraint
      where conrelid = to_regclass('public.valuation_research_partial_quotes') and contype = 'p' and convalidated
      and pg_get_constraintdef(oid) = 'PRIMARY KEY (session_date, roster_sha256, payload_sha256)') as identity,
      (select count(*)::int from pg_constraint
      where conrelid = to_regclass('public.valuation_research_partial_quotes') and contype = 'c' and convalidated) as checks
  `;
  if (!partialQuotes?.identity || partialQuotes.checks !== 2) throw new Error("Could not verify partial research quotes.");
  console.log("[amber-migrate] Verified partial research quotes.");

  const [productEntries] = await sql`
    select exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_product_entries')
      and contype = 'p' and convalidated and pg_get_constraintdef(oid) = 'PRIMARY KEY (quarter, revision_sha256)') as identity,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_product_entries')
      and conname = 'valuation_product_entry_one_successor' and contype = 'u' and convalidated) as successor,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_product_entries')
      and conname = 'valuation_product_entry_parent' and contype = 'f' and convalidated) as parent,
      exists (select 1 from pg_index where indexrelid = to_regclass('public.valuation_product_entry_one_root_idx')
      and indisunique and indisvalid) as root,
      (select count(*)::int from pg_constraint where conrelid = to_regclass('public.valuation_research_product_entries')
      and contype = 'c' and convalidated) as checks
  `;
  if (!productEntries?.identity || !productEntries.successor || !productEntries.parent || !productEntries.root ||
      productEntries.checks !== 4) throw new Error("Could not verify product entry revisions.");
  console.log("[amber-migrate] Verified product entry revisions.");

  const [splitArchive] = await sql`
    select exists(select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_split_snapshots')
        and confrelid = to_regclass('public.valuation_research_source_objects')
        and contype = 'f' and convalidated) as source_reference,
      to_regclass('public.valuation_research_split_observed_idx') is not null as observation_index
  `;
  if (!splitArchive?.source_reference || !splitArchive.observation_index) {
    throw new Error("Could not verify hosted split snapshots.");
  }
  console.log("[amber-migrate] Verified hosted split snapshots.");

  const [publicCheckpoints] = await sql`
    select
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_public_checkpoints')
        and contype = 'p' and convalidated and pg_get_constraintdef(oid) = 'PRIMARY KEY (quarter, entry_sha256, horizon, evidence_sha256)') as identity,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_public_checkpoints')
        and conname = 'valuation_public_checkpoint_successor' and contype = 'u' and convalidated) as successor,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_public_checkpoints')
        and conname = 'valuation_public_checkpoint_parent' and contype = 'f' and convalidated) as parent,
      exists (select 1 from pg_index where indexrelid = to_regclass('public.valuation_public_checkpoint_one_root_idx')
        and indisunique and indisvalid) as root,
      (select count(*)::int from pg_constraint where conrelid = to_regclass('public.valuation_research_public_checkpoints')
        and contype = 'c' and convalidated) as checks,
      exists (select 1 from information_schema.columns where table_schema = 'public'
        and table_name = 'valuation_research_public_checkpoints' and column_name = 'source_sha256s'
        and udt_name = '_text' and is_nullable = 'NO') as objects
  `;
  if (!publicCheckpoints?.identity || !publicCheckpoints.successor || !publicCheckpoints.parent ||
      !publicCheckpoints.root || publicCheckpoints.checks !== 4 || !publicCheckpoints.objects) {
    throw new Error("Could not verify public checkpoint archives.");
  }
  console.log("[amber-migrate] Verified public checkpoint archives.");

  const [publicReviews] = await sql`
    select
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_public_reviews')
        and contype = 'p' and convalidated and pg_get_constraintdef(oid) = 'PRIMARY KEY (quarter, payload_sha256)') as identity,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_public_reviews')
        and contype = 'u' and convalidated and conname = 'valuation_research_public_review_one_successor'
        and pg_get_constraintdef(oid) = 'UNIQUE (quarter, parent_sha256)') as one_successor,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_public_reviews')
        and contype = 'f' and convalidated and conname = 'valuation_research_public_review_parent'
        and confrelid = to_regclass('public.valuation_research_public_reviews')
        and pg_get_constraintdef(oid) like 'FOREIGN KEY (quarter, parent_sha256)%') as parent_reference,
      exists (select 1 from pg_index where indexrelid = to_regclass('public.valuation_research_public_review_one_root_idx')
        and indisunique and indisvalid and pg_get_expr(indpred, indrelid) like '%parent_sha256 IS NULL%') as one_root,
      (select count(*)::int from pg_constraint where conrelid = to_regclass('public.valuation_research_public_reviews')
        and contype = 'c' and convalidated and conname in ('valuation_research_public_review_quarter',
          'valuation_research_public_review_parent_format', 'valuation_research_public_review_size',
          'valuation_research_public_review_digest')) as integrity_checks,
      (select count(*)::int from information_schema.columns where table_schema = 'public'
        and table_name = 'valuation_research_public_reviews' and is_nullable = 'NO'
        and ((column_name in ('quarter', 'payload_sha256') and udt_name = 'text')
          or (column_name = 'payload' and udt_name = 'bytea')
          or (column_name = 'recorded_at' and udt_name = 'timestamptz'))) as required_columns
  `;
  if (!publicReviews?.identity || !publicReviews.one_successor || !publicReviews.parent_reference ||
      !publicReviews.one_root || publicReviews.integrity_checks !== 4 || publicReviews.required_columns !== 4) {
    throw new Error("Could not verify public quarterly review archives.");
  }
  console.log("[amber-migrate] Verified public quarterly review archives.");

  const [productReviews] = await sql`
    select
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_product_reviews')
        and contype = 'p' and convalidated and pg_get_constraintdef(oid) = 'PRIMARY KEY (quarter, payload_sha256)') as identity,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_product_reviews')
        and contype = 'u' and convalidated and conname = 'valuation_research_product_review_one_successor'
        and pg_get_constraintdef(oid) = 'UNIQUE (quarter, parent_sha256)') as one_successor,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_product_reviews')
        and contype = 'f' and convalidated and conname = 'valuation_research_product_review_parent'
        and confrelid = to_regclass('public.valuation_research_product_reviews')
        and pg_get_constraintdef(oid) like 'FOREIGN KEY (quarter, parent_sha256)%') as parent_reference,
      exists (select 1 from pg_index where indexrelid = to_regclass('public.valuation_research_product_review_one_root_idx')
        and indisunique and indisvalid and pg_get_expr(indpred, indrelid) like '%parent_sha256 IS NULL%') as one_root,
      (select count(*)::int from pg_constraint where conrelid = to_regclass('public.valuation_research_product_reviews')
        and contype = 'c' and convalidated and conname in ('valuation_research_product_review_quarter',
          'valuation_research_product_review_parent_format', 'valuation_research_product_review_size',
          'valuation_research_product_review_digest')) as integrity_checks,
      (select count(*)::int from information_schema.columns where table_schema = 'public'
        and table_name = 'valuation_research_product_reviews' and is_nullable = 'NO'
        and ((column_name in ('quarter', 'payload_sha256') and udt_name = 'text')
          or (column_name = 'payload' and udt_name = 'bytea')
          or (column_name = 'recorded_at' and udt_name = 'timestamptz'))) as required_columns
  `;
  if (!productReviews?.identity || !productReviews.one_successor || !productReviews.parent_reference ||
      !productReviews.one_root || productReviews.integrity_checks !== 4 || productReviews.required_columns !== 4) {
    throw new Error("Could not verify product quarterly review archives.");
  }
  console.log("[amber-migrate] Verified product quarterly review archives.");

  const [secAttempts] = await sql`
    select exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_sec_attempts')
      and contype = 'p' and convalidated and pg_get_constraintdef(oid) = 'PRIMARY KEY (attempt_id, phase)') as identity,
      exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_sec_attempts')
        and conname = 'valuation_sec_attempt_start' and contype = 'f' and convalidated) as parent,
      exists (select 1 from pg_index where indexrelid = to_regclass('public.valuation_sec_attempt_history_idx') and indisvalid) as history,
      (select count(*)::int from pg_constraint where conrelid = to_regclass('public.valuation_research_sec_attempts')
        and contype = 'c' and convalidated) as checks,
      exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'valuation_research_sec_attempts'
        and column_name = 'source_sha256s' and udt_name = '_text' and is_nullable = 'NO') as objects
  `;
  if (!secAttempts?.identity || !secAttempts.parent || !secAttempts.history || secAttempts.checks !== 4 || !secAttempts.objects) {
    throw new Error("Could not verify hosted SEC attempts.");
  }
  console.log("[amber-migrate] Verified hosted SEC attempts.");

  const [delistingArchive] = await sql`
    select
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_delisting_indexes') and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (index_date, source_sha256)') as source_identity,
      exists (select 1 from pg_constraint
        where conrelid = to_regclass('public.valuation_research_delisting_indexes') and contype = 'c' and convalidated
          and conname = 'valuation_research_delisting_index_evidence'
          and pg_get_constraintdef(oid) like '%jsonb_typeof(notices)%') as evidence_shape,
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'valuation_research_delisting_indexes' and is_nullable = 'NO'
          and ((column_name = 'index_date' and udt_name = 'date')
            or (column_name = 'source_sha256' and udt_name = 'text')
            or (column_name = 'notices' and udt_name = 'jsonb')
            or (column_name = 'recorded_at' and udt_name = 'timestamptz'))) as required_columns
  `;
  if (!delistingArchive?.source_identity || !delistingArchive.evidence_shape || delistingArchive.required_columns !== 4) {
    throw new Error("Could not verify the valuation research delisting index archive.");
  }
  console.log("[amber-migrate] Verified valuation research delisting index archive.");
  const [delistingSources] = await sql`
    select exists (select 1 from pg_constraint where conrelid = to_regclass('public.valuation_research_delisting_index_sources')
      and contype = 'p' and convalidated) as identity,
      (select count(*)::int from pg_constraint where conrelid = to_regclass('public.valuation_research_delisting_index_sources')
        and contype = 'f' and convalidated) as foreign_keys,
      (select count(*)::int from information_schema.columns where table_schema = 'public'
        and table_name = 'valuation_research_delisting_index_sources' and is_nullable = 'NO'
        and ((column_name = 'index_date' and udt_name = 'date') or (column_name = 'source_sha256' and udt_name = 'text')
          or (column_name = 'notices_sha256' and udt_name = 'text') or (column_name = 'verified_at' and udt_name = 'timestamptz'))) as required_columns
  `;
  if (!delistingSources?.identity || delistingSources.foreign_keys !== 2 || delistingSources.required_columns !== 4) {
    throw new Error("Could not verify valuation delisting source custody.");
  }
  console.log("[amber-migrate] Verified valuation delisting source custody.");
  const [searchIndexSnapshotTable] = await sql`
    select exists (select 1 from pg_constraint
      where conrelid = to_regclass('public.search_index_snapshots') and contype = 'p' and convalidated
        and pg_get_constraintdef(oid) = 'PRIMARY KEY (key)') as primary_key,
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'search_index_snapshots' and is_nullable = 'NO'
          and ((column_name = 'key' and udt_name = 'text')
            or (column_name = 'exchange_date' and udt_name = 'text')
            or (column_name = 'entries' and udt_name = 'jsonb')
            or (column_name = 'updated_at' and udt_name = 'timestamptz'))) as required_columns
  `;
  if (!searchIndexSnapshotTable?.primary_key || searchIndexSnapshotTable.required_columns !== 4) {
    throw new Error("Could not verify the search_index_snapshots table.");
  }
  console.log("[amber-migrate] Verified search_index_snapshots.");

  const [queryIndexes] = await sql`
    select count(*)::int as valid_indexes
    from pg_index
    where indisvalid and indisready
      and indexrelid in (
        to_regclass('public.user_valuation_presets_public_updated_idx'),
        to_regclass('public.user_valuation_presets_public_ticker_updated_idx'),
        to_regclass('public.diffs_date_idx'),
        to_regclass('public.diffs_type_date_idx')
      )
  `;
  if (queryIndexes?.valid_indexes !== 4) {
    throw new Error("Could not verify query performance indexes on user_valuation_presets and filing_diffs.");
  }
  console.log("[amber-migrate] Verified query performance indexes.");

  const [apiUsageTable] = await sql`
    select
      exists (
        select 1 from pg_constraint
        where conrelid = to_regclass('public.api_usage_counts') and contype = 'p' and convalidated
          and pg_get_constraintdef(oid) = 'PRIMARY KEY (day, surface, operation, client_group, outcome)'
      ) as primary_key,
      (select count(*)::int from information_schema.columns
        where table_schema = 'public' and table_name = 'api_usage_counts' and is_nullable = 'NO'
          and column_name in ('day', 'surface', 'operation', 'client_group', 'outcome', 'count')) as required_columns
  `;
  if (!apiUsageTable?.primary_key || apiUsageTable.required_columns !== 6) {
    throw new Error("Could not verify the api_usage_counts table.");
  }
  console.log("[amber-migrate] Verified api_usage_counts.");
}

await migrate();
