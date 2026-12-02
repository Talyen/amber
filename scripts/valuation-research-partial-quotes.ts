import assert from "node:assert/strict";
import { Client } from "pg";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import type { ProductQuote, SourceCompany } from "./valuation-research-live-source.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

type QuoteSecurity = Pick<SourceCompany, "ticker" | "exchange" | "cik" | "price" | "priceAsOf" | "marketCap">;
type PartialAttempt = { schemaVersion: 1; session: string; rosterSha256: string; observedAt: string; quotes: ProductQuote[] };
const source = "Yahoo Finance regular-session daily close, captured directly for valuation research";

export function researchQuoteRosterDigest(roster: readonly QuoteSecurity[]) {
  return sha256(encode(roster.map(({ ticker, exchange, cik, price, priceAsOf, marketCap }) =>
    ({ ticker, exchange, cik, price, priceAsOf, marketCap })).toSorted((a, b) => a.ticker.localeCompare(b.ticker))));
}

function verifyAttempt(attempt: PartialAttempt, session: ExchangeSession, rosterSha256: string, now: number) {
  assert.equal(attempt.schemaVersion, 1);
  assert.equal(attempt.session, session.date);
  assert.equal(attempt.rosterSha256, rosterSha256);
  const observed = Date.parse(attempt.observedAt);
  assert.ok(Number.isFinite(observed) && new Date(observed).toISOString() === attempt.observedAt &&
    observed >= Date.parse(session.closeAt) && observed <= now, "Partial quote observation is outside the session clock.");
  assert.ok(Array.isArray(attempt.quotes) && attempt.quotes.length > 0 && attempt.quotes.length <= 1000);
  assert.equal(new Set(attempt.quotes.map(({ ticker }) => ticker)).size, attempt.quotes.length);
  for (const quote of attempt.quotes) {
    assert.ok(typeof quote.ticker === "string" && quote.ticker.length > 0 && typeof quote.exchange === "string" &&
      /^\d{1,10}$/.test(quote.cik) && Number(quote.cik) > 0 && quote.priceAsOf === session.date &&
      Number.isFinite(quote.price) && quote.price > 0 && Number.isFinite(quote.marketCap) && quote.marketCap > 0 &&
      typeof quote.volume === "number" && Number.isFinite(quote.volume) && quote.volume > 0 && quote.source === source,
    "Invalid partial research close.");
  }
}

function database() {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for partial quote custody.");
  return new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

export async function savePartialResearchQuotes(
  session: ExchangeSession, rosterSha256: string, quotes: ProductQuote[], observedAt = Date.now(),
) {
  assert.match(rosterSha256, /^[a-f0-9]{64}$/);
  const attempt: PartialAttempt = { schemaVersion: 1, session: session.date, rosterSha256,
    observedAt: new Date(observedAt).toISOString(), quotes };
  verifyAttempt(attempt, session, rosterSha256, Date.now());
  const payload = Buffer.from(encode(attempt));
  assert.ok(payload.length <= 1048576);
  const digest = sha256(payload);
  const client = database();
  try {
    await client.connect();
    await client.query(`insert into valuation_research_partial_quotes
      (session_date, roster_sha256, payload_sha256, observed_at, payload) values ($1,$2,$3,$4,$5)
      on conflict do nothing`, [session.date, rosterSha256, digest, attempt.observedAt, payload]);
    const saved = (await client.query<{ payload: Buffer; observed_at: Date }>(`select payload, observed_at
      from valuation_research_partial_quotes where session_date=$1 and roster_sha256=$2 and payload_sha256=$3`,
    [session.date, rosterSha256, digest])).rows[0];
    assert.ok(saved && saved.payload.equals(payload) && saved.observed_at.toISOString() === attempt.observedAt,
      "Partial quote archive conflicts with the source attempt.");
  } finally { await client.end(); }
}

export async function loadPartialResearchQuotes(session: ExchangeSession, rosterSha256: string, now = Date.now()) {
  assert.match(rosterSha256, /^[a-f0-9]{64}$/);
  const client = database();
  try {
    await client.connect();
    const rows = (await client.query<{ payload: Buffer; payload_sha256: string; observed_at: Date }>(
      `select payload, payload_sha256, observed_at from valuation_research_partial_quotes
       where session_date=$1 and roster_sha256=$2 order by observed_at, payload_sha256 limit 10001`,
      [session.date, rosterSha256])).rows;
    assert.ok(rows.length <= 10000, "Too many partial quote attempts.");
    return rows.map(({ payload, payload_sha256, observed_at }) => {
      assert.ok(payload.length <= 1048576 && sha256(payload) === payload_sha256);
      const attempt = JSON.parse(payload.toString("utf8")) as PartialAttempt;
      assert.equal(payload.toString("utf8"), encode(attempt));
      assert.equal(observed_at.toISOString(), attempt.observedAt);
      verifyAttempt(attempt, session, rosterSha256, now);
      return { ...attempt, payloadSha256: payload_sha256 };
    });
  } finally { await client.end(); }
}
