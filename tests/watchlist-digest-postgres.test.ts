import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchFilingAlerts } from "../scripts/send-filing-alerts.ts";
import { connectNeon } from "./helpers/app-source.ts";
import { readFixtureSchema } from "./helpers/fixture-schema.ts";
import { createTestDatabase, seedCompany, skipWithoutPostgres } from "./helpers/postgres.ts";

test("a watchlist digest does not repeat signals from the previous digest", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await createTestDatabase(t);
  await client.query(readFixtureSchema());
  const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  await seedCompany(client, { ticker: "NVDA", name: "NVIDIA" });
  await client.query(`
    insert into "user" (id, name, email, email_verified) values ('reader', 'Reader', 'reader@example.test', true);
    insert into user_watchlists (id, user_id, ticker) values ('w', 'reader', 'NVDA');
    insert into user_alert_preferences (user_id, watchlist_digest, include_filing_diffs, include_form4_buys, last_digest_sent_at)
    values ('reader', true, true, true, now() - interval '23 hours');
  `);
  const stored = { before: "now() - interval '24 hours'", after: "now() - interval '1 hour'" };
  for (const [id, when] of Object.entries(stored)) {
    await client.query(`insert into filing_diffs (id, ticker, filing_type, filing_date, accession_number, section, category,
      materiality, headline, summary, prior_excerpt, current_excerpt, signal_note, created_at)
      values ($1, 'NVDA', '10-Q', $2, $1, '', '', 'High', $1 || ' diff', '', '', '', '', ${when})`, [id, day(4)]);
    await client.query(`insert into insider_trades (id, ticker, filing_date, insider_name, insider_title, transaction_type,
      shares, price_per_share, total_value, accession_number, created_at)
      values ($1, 'NVDA', $2, $1 || ' buyer', 'Director', 'Buy', 1, 1, 1, $1, ${when})`, [id, day(4)]);
  }

  connectNeon(t, client);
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

test("watchlist digests apply filing preferences before limiting recent results", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await createTestDatabase(t);
  await client.query(readFixtureSchema());
  const today = new Date().toISOString().slice(0, 10);
  await seedCompany(client, {
    ticker: "AUDP", cik: "1000001", name: "Audit Corp", sector: "Technology",
    lastFilingDate: today, lastFilingPeriodEnd: today,
  });
  await client.query(`
    insert into "user" (id, name, email, email_verified)
    values ('filing-digest-subscriber', 'Fixture Subscriber', 'filing-digest@example.test', true);
    insert into user_watchlists (id, user_id, ticker)
    values ('filing-digest-subscriber:AUDP', 'filing-digest-subscriber', 'AUDP');
    insert into user_alert_preferences (user_id, watchlist_digest, include_filing_diffs,
      include_form4_buys, include_form8k, include_valuation_triggers)
    values ('filing-digest-subscriber', true, true, false, false, false);
    insert into filing_diffs (id, ticker, filing_type, filing_date, accession_number, section,
      category, materiality, headline, summary, prior_excerpt, current_excerpt, signal_note)
    select 'digest-8k-' || n, 'AUDP', '8-K', (now() AT TIME ZONE 'UTC')::date::text,
      'fixture', 'Item 2.02', 'Other', 'Medium', 'Company event ' || n, '', '', '', ''
    from generate_series(1, 20) as n;
    insert into filing_diffs (id, ticker, filing_type, filing_date, accession_number, section,
      category, materiality, headline, summary, prior_excerpt, current_excerpt, signal_note)
    values ('digest-eligible', 'AUDP', '10-Q', ((now() AT TIME ZONE 'UTC')::date - 1)::text,
      'fixture', 'Item 2', 'Other', 'High', 'Quarterly filing belongs in digest', '', '', '', '');
  `);

  connectNeon(t, client);
  const messages: Array<{ html: string }> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    messages.push(JSON.parse(String(options.body)));
    return new Response(null, { status: 200 });
  });
  await dispatchFilingAlerts({
    databaseUrl: "postgresql://fixture:fixture@fixture.example/database", resendKey: "fixture", wait: async () => {},
  });
  await dispatchFilingAlerts({
    databaseUrl: "postgresql://fixture:fixture@fixture.example/database", resendKey: "fixture", wait: async () => {},
  });

  assert.equal(messages.length, 1);
  assert.match(messages[0].html, /Quarterly filing belongs in digest/);
  assert.doesNotMatch(messages[0].html, /Company event/);
});
