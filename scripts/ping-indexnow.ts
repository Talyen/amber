import { neon } from "@neondatabase/serverless";
import { buildIndexNowPayload, INDEXNOW_ENDPOINT, INDEXNOW_KEY } from "../src/lib/indexnow.ts";
import { SITE_URL } from "../src/lib/site.ts";

const dryRun = process.argv.includes("--dry-run");
const daysArg = process.argv.find((arg) => arg.startsWith("--days="));
const lookbackDays = daysArg ? Math.max(1, Math.min(30, Number(daysArg.split("=")[1]) || 3)) : 3;

const siteUrl = (process.env.AMBER_PROD_URL || process.env.NEXT_PUBLIC_SITE_URL || SITE_URL).replace(/\/$/, "");
const key = (process.env.INDEXNOW_KEY || INDEXNOW_KEY).trim();

const corePaths = [
  "/",
  "/feed",
  "/sectors",
  "/widgets",
  "/filings/upcoming",
  "/rankings",
  "/rankings/highest-stock-based-compensation",
  "/rankings/biggest-share-buybacks",
  "/rankings/lowest-implied-growth",
  "/rankings/largest-insider-buys",
  "/rankings/highest-true-fcf-margin",
  "/rankings/highest-rule-of-40",
  "/rankings/highest-true-fcf-yield",
  "/rankings/cheapest-banks-by-ptbv",
  "/rankings/cheapest-reits-by-pffo",
  "/rankings/most-diluted-tech-stocks",
  "/research",
  "/research/weekly",
  "/research/true-free-cash-flow",
  "/research/reverse-dcf",
  "/research/sbc-dilution",
  "/research/bank-valuation-rotce",
  "/research/reit-ffo-valuation",
  "/reverse-dcf-calculator",
  "/sbc-dilution-calculator",
  "/fcf-yield-calculator",
  "/rule-of-40-calculator",
];

async function collectFreshPaths(): Promise<string[]> {
  const paths = [...corePaths];
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.log("DATABASE_URL not set; submitting core freshly updated routes only.");
    return paths;
  }

  const sql = neon(databaseUrl);

  const recentDiffs = await sql`
    SELECT id, ticker
    FROM filing_diffs
    WHERE materiality IN ('High', 'Medium')
      AND created_at >= now() - make_interval(days => ${lookbackDays}::int)
    ORDER BY filing_date DESC, created_at DESC
    LIMIT 150
  ` as { id: string; ticker: string }[];

  for (const row of recentDiffs) {
    paths.push(`/filings/${encodeURIComponent(row.id)}`);
    paths.push(`/t/${encodeURIComponent(row.ticker)}`);
    paths.push(`/t/${encodeURIComponent(row.ticker)}/filings`);
  }

  const recentCompanies = await sql`
    SELECT ticker
    FROM companies
    WHERE is_active = true
      AND updated_at >= now() - make_interval(days => ${lookbackDays}::int)
    ORDER BY market_cap DESC
    LIMIT 150
  ` as { ticker: string }[];

  for (const row of recentCompanies) {
    paths.push(`/t/${encodeURIComponent(row.ticker)}`);
  }

  return paths;
}

const paths = await collectFreshPaths();
const payload = buildIndexNowPayload(paths, siteUrl, key);

if (payload.urlList.length === 0) {
  console.log("No URLs to submit to IndexNow.");
  process.exit(0);
}

if (dryRun) {
  console.log(`IndexNow dry run (${payload.urlList.length} URLs for ${payload.host}):`);
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}

const response = await fetch(INDEXNOW_ENDPOINT, {
  method: "POST",
  headers: { "Content-Type": "application/json; charset=utf-8" },
  body: JSON.stringify(payload),
});

if (!response.ok) {
  const body = await response.text().catch(() => "");
  console.error(`IndexNow submission failed (${response.status}): ${body.slice(0, 300)}`);
  process.exit(1);
}

console.log(`IndexNow accepted ${payload.urlList.length} URLs for ${payload.host} (HTTP ${response.status}).`);
