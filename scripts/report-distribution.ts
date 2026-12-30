import { execFileSync } from "node:child_process";
import { neon } from "@neondatabase/serverless";

const url = process.env.DATABASE_URL;
const days = Number(process.argv[2] ?? 14);
if (!url) throw new Error("DATABASE_URL is required.");
if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("Choose a range from 1 to 365 days.");

const sql = neon(url);
type DistributionRow = { route: string; source: string; event: string; total: number };

// Distribution events moved from Postgres to Vercel metrics, which keep 90 days.
// Older counts remain in distribution_counts.
const storedDistribution = await sql`
  SELECT route_group AS route, source_group AS source, event, sum(count)::int AS total
  FROM distribution_counts
  WHERE day >= (now() at time zone 'UTC')::date - ${days - 1}::int
  GROUP BY route_group, source_group, event
` as DistributionRow[];
const { summary: meteredDistribution } = JSON.parse(execFileSync("vercel", [
  "metrics", "--project", "amber", "--scope", "talyen-s-projects", "--json", "--since", `${Math.min(days, 89)}d`,
  "--data", JSON.stringify({
    metrics: { total: { metric: "distribution.events", aggregation: "sum" } },
    groupBy: ["route", "source", "event"],
    rowLimit: 500,
  }),
], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })) as { summary: DistributionRow[] };

const distribution = new Map<string, DistributionRow>();
for (const { route, source, event, total } of [...storedDistribution, ...meteredDistribution]) {
  const key = [route, source, event].join("|");
  distribution.set(key, { route, source, event, total: total + (distribution.get(key)?.total ?? 0) });
}
console.table(
  [...distribution.values()].sort(
    (a, b) => a.route.localeCompare(b.route) || a.source.localeCompare(b.source) || a.event.localeCompare(b.event),
  ),
);

type UsageRow = { surface: string; operation: string; client: string; outcome: string; total: number };

// API calls moved from Postgres to Vercel metrics, which keep 90 days. Older counts remain in api_usage_counts.
const storedUsage = await sql`
  SELECT surface, operation, client_group AS client, outcome, sum(count)::int AS total
  FROM api_usage_counts
  WHERE day >= (now() at time zone 'UTC')::date - ${days - 1}::int
  GROUP BY surface, operation, client_group, outcome
` as UsageRow[];
const { summary: meteredUsage } = JSON.parse(execFileSync("vercel", [
  "metrics", "--project", "amber", "--scope", "talyen-s-projects", "--json", "--since", `${Math.min(days, 89)}d`,
  "--data", JSON.stringify({
    metrics: { total: { metric: "api.requests", aggregation: "sum" } },
    groupBy: ["surface", "operation", "client", "outcome"],
    rowLimit: 500,
  }),
], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })) as { summary: UsageRow[] };

const usage = new Map<string, UsageRow>();
for (const { surface, operation, client, outcome, total } of [...storedUsage, ...meteredUsage]) {
  const key = [surface, operation, client, outcome].join("|");
  usage.set(key, { surface, operation, client, outcome, total: total + (usage.get(key)?.total ?? 0) });
}
console.log(`\nMCP tool and public API requests, last ${days} days`);
console.table([...usage.values()].sort((a, b) => a.surface.localeCompare(b.surface) || b.total - a.total));

// Conversions come from the records each flow already keeps, so no extra writes are needed.
// A re-confirmed subscriber counts on their latest confirmation; withdrawn Arena entries are gone.
const conversions = await sql`
  WITH days AS (
    SELECT generate_series((now() at time zone 'UTC')::date - ${days - 1}::int, (now() at time zone 'UTC')::date, interval '1 day')::date AS day
  )
  SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
    (SELECT count(*)::int FROM "user" u WHERE (u.created_at at time zone 'UTC')::date = d.day) AS accounts,
    (SELECT count(*)::int FROM weekly_digest_subscribers s WHERE (s.created_at at time zone 'UTC')::date = d.day) AS digest_requests,
    (SELECT count(*)::int FROM weekly_digest_subscribers s WHERE (s.confirmed_at at time zone 'UTC')::date = d.day) AS digest_confirmations,
    (SELECT count(*)::int FROM arena_portfolios p WHERE p.is_bot = 0 AND (p.locked_at at time zone 'UTC')::date = d.day) AS arena_entries
  FROM days d
  ORDER BY d.day DESC
`;
console.log(`\nAccount, Sunday Signal and Arena conversions, last ${days} days (divide by Vercel Analytics page views for rates)`);
console.table(conversions);
