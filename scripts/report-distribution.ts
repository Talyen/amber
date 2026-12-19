import { neon } from "@neondatabase/serverless";

const url = process.env.DATABASE_URL;
const days = Number(process.argv[2] ?? 14);
if (!url) throw new Error("DATABASE_URL is required.");
if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("Choose a range from 1 to 365 days.");

const sql = neon(url);
const rows = await sql`
  SELECT route_group AS route, source_group AS source, event, sum(count)::int AS total
  FROM distribution_counts
  WHERE day >= (now() at time zone 'UTC')::date - ${days - 1}::int
  GROUP BY route_group, source_group, event
  ORDER BY route_group, source_group, event
`;
console.table(rows);

const usage = await sql`
  SELECT surface, operation, client_group AS client, outcome, sum(count)::int AS total
  FROM api_usage_counts
  WHERE day >= (now() at time zone 'UTC')::date - ${days - 1}::int
  GROUP BY surface, operation, client_group, outcome
  ORDER BY surface, total DESC
`;
console.log(`\nMCP and public API requests, last ${days} days`);
console.table(usage);

const mcpFunnel = await sql`
  SELECT
    client_group AS client,
    sum(CASE WHEN operation = 'initialize' AND outcome = 'ok' THEN count ELSE 0 END)::int AS initialize,
    sum(CASE WHEN operation = 'tools/list' AND outcome = 'ok' THEN count ELSE 0 END)::int AS tools_list,
    sum(CASE WHEN operation LIKE 'amber_%' AND outcome = 'ok' THEN count ELSE 0 END)::int AS tool_calls,
    sum(CASE WHEN outcome <> 'ok' THEN count ELSE 0 END)::int AS errors
  FROM api_usage_counts
  WHERE surface = 'mcp'
    AND day >= (now() at time zone 'UTC')::date - ${days - 1}::int
  GROUP BY client_group
  ORDER BY tool_calls DESC, initialize DESC
`;
console.log(`\nMCP funnel by client, last ${days} days`);
console.table(mcpFunnel);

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
