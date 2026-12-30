import assert from "node:assert/strict";
import { test } from "node:test";
import { neonConfig } from "@neondatabase/serverless";
import { dispatchFilingAlerts } from "../scripts/send-filing-alerts.ts";
import { readFixtureSchema } from "./helpers/fixture-schema.ts";
import { createTestDatabase, skipWithoutPostgres } from "./helpers/postgres.ts";

test("a watchlist digest does not repeat signals from the previous digest", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await createTestDatabase(t);
  await client.query(readFixtureSchema());
  const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  await client.query(`
    insert into "user" (id, name, email, email_verified) values ('reader', 'Reader', 'reader@example.test', true);
    insert into companies (ticker, cik, name, exchange, sector, tagline, price, market_cap, cash_and_equiv, total_debt,
      last_filing_type, last_filing_date, last_filing_period_end, last_filing_accession, default_dcf)
    values ('NVDA', '1045810', 'NVIDIA', 'NASDAQ', 'Semiconductors', '', 100, 1000, 0, 0, '10-Q', '2026-01-15', '2025-12-31', 'x', '{}');
    insert into user_watchlists (id, user_id, ticker) values ('w', 'reader', 'NVDA');
    insert into user_alert_preferences (user_id, watchlist_digest, include_filing_diffs, include_form4_buys, last_digest_sent_at)
    values ('reader', true, true, true, now() - interval '23 hours');
  `);
  const stored = { before: "now() - interval '24 hours'", after: "now() - interval '1 hour'" };
  for (const [id, when] of Object.entries(stored)) {
    await client.query(`insert into filing_diffs (id, ticker, filing_type, filing_date, accession_number, section, category,
      materiality, headline, summary, prior_excerpt, current_excerpt, signal_note, created_at)
      values ($1, 'NVDA', '10-Q', $2, $1, '', '', 'High', $1 || ' diff', '', '', '', '', ${when})`, [id, day(2)]);
    await client.query(`insert into insider_trades (id, ticker, filing_date, insider_name, insider_title, transaction_type,
      shares, price_per_share, total_value, accession_number, created_at)
      values ($1, 'NVDA', $2, $1 || ' buyer', 'Director', 'Buy', 1, 1, 1, $1, ${when})`, [id, day(1)]);
  }

  const originalNeonFetch = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = originalNeonFetch; });
  neonConfig.fetchFunction = async (_url: string, options: RequestInit) => {
    const { query, params } = JSON.parse(String(options.body));
    const { rows, fields, command, rowCount } = await client.query({
      text: query, values: params, rowMode: "array", types: { getTypeParser: () => (value: string) => value },
    });
    return Response.json({ rows, fields, command, rowCount });
  };
  const messages: Array<{ subject: string; html: string }> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    messages.push(JSON.parse(String(options.body)));
    return new Response(null, { status: 200 });
  });
  await dispatchFilingAlerts({
    databaseUrl: "postgresql://fixture:fixture@fixture.example/database", resendKey: "fixture", wait: async () => {},
  });

  assert.equal(messages.length, 1);
  assert.match(messages[0].subject, /2 new signals/);
  assert.match(messages[0].html, /after diff/);
  assert.match(messages[0].html, /buyer after/i);
  assert.doesNotMatch(messages[0].html, /before/i);
});
