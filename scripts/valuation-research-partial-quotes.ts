import assert from "node:assert/strict";
import { Client } from "pg";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import type { ProductQuote } from "./valuation-research-live-source.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";
import { researchCloseFromChart, researchCloseUrl, type QuoteSecurity, type ResearchChart } from "./valuation-research-close-chart.ts";

export type ResearchCloseEvidence = { quote: ProductQuote; url: string; cutoffAt: string; requestedAt: string;
  receivedAt: string; responseSha256: string; responseBase64: string };
type PartialAttempt = { schemaVersion: 1; session: string; rosterSha256: string; observedAt: string; evidence: ResearchCloseEvidence[] };

export function researchQuoteRosterDigest(roster: readonly QuoteSecurity[]) {
  return sha256(encode(roster.map(({ ticker, exchange, cik, price, priceAsOf, marketCap }) =>
    ({ ticker, exchange, cik, price, priceAsOf, marketCap })).toSorted((a, b) => a.ticker.localeCompare(b.ticker))));
}

function verifyAttempt(attempt: PartialAttempt, session: ExchangeSession, rosterSha256: string,
  roster: readonly QuoteSecurity[], now: number) {
  assert.equal(attempt.schemaVersion, 1);
  assert.equal(attempt.session, session.date);
  assert.equal(attempt.rosterSha256, rosterSha256);
  const observed = Date.parse(attempt.observedAt);
  assert.ok(Number.isFinite(observed) && new Date(observed).toISOString() === attempt.observedAt &&
    observed >= Date.parse(session.closeAt) && observed <= now, "Partial quote observation is outside the session clock.");
  assert.equal(researchQuoteRosterDigest(roster), rosterSha256);
  assert.ok(Array.isArray(attempt.evidence) && attempt.evidence.length > 0 && attempt.evidence.length <= 6);
  assert.equal(new Set(attempt.evidence.map(({ quote }) => quote.ticker)).size, attempt.evidence.length);
  const byTicker = new Map(roster.map((issuer) => [issuer.ticker, issuer]));
  for (const item of attempt.evidence) {
    const issuer = byTicker.get(item.quote.ticker);
    assert.ok(issuer, "The partial quote is absent from the frozen roster.");
    const cutoff = Date.parse(item.cutoffAt), requested = Date.parse(item.requestedAt), received = Date.parse(item.receivedAt);
    assert.ok([cutoff, requested, received].every(Number.isFinite) &&
      new Date(cutoff).toISOString() === item.cutoffAt && new Date(requested).toISOString() === item.requestedAt &&
      new Date(received).toISOString() === item.receivedAt &&
      cutoff >= Date.parse(session.closeAt) && cutoff <= requested && requested <= received && received <= observed,
    "Partial quote request and response clocks are inconsistent.");
    assert.equal(item.url, researchCloseUrl(issuer, cutoff), "Partial quote request differs from the frozen issuer.");
    const bytes = Buffer.from(item.responseBase64, "base64");
    assert.ok(bytes.length > 0 && bytes.length <= 65536 && bytes.toString("base64") === item.responseBase64);
    assert.equal(sha256(bytes), item.responseSha256, "Partial quote source response changed.");
    const response = JSON.parse(bytes.toString("utf8")) as { chart?: { result?: ResearchChart[] } };
    const chart = response.chart?.result?.[0];
    const replay = chart && researchCloseFromChart(issuer, session, cutoff, chart);
    assert.ok(replay && encode(replay) === encode(item.quote), "Partial quote does not replay from its source response.");
  }
}

function database() {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for partial quote custody.");
  return new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

export async function savePartialResearchQuotes(
  session: ExchangeSession, rosterSha256: string, roster: readonly QuoteSecurity[],
  evidence: ResearchCloseEvidence[], observedAt = Date.now(),
) {
  assert.match(rosterSha256, /^[a-f0-9]{64}$/);
  const attempt: PartialAttempt = { schemaVersion: 1, session: session.date, rosterSha256,
    observedAt: new Date(observedAt).toISOString(), evidence };
  verifyAttempt(attempt, session, rosterSha256, roster, Date.now());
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

export async function loadPartialResearchQuotes(
  session: ExchangeSession, rosterSha256: string, roster: readonly QuoteSecurity[], now = Date.now(),
) {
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
      verifyAttempt(attempt, session, rosterSha256, roster, now);
      return { ...attempt, quotes: attempt.evidence.map(({ quote }) => quote), payloadSha256: payload_sha256 };
    });
  } finally { await client.end(); }
}
