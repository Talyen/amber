import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Client } from "pg";
import { loadScheduledResearchQuotes, mergeResearchQuoteAttempts, requireResearchQuoteCoverage } from "../scripts/valuation-research-close-fallback.ts";
import { loadPartialResearchQuotes, researchQuoteRosterDigest, savePartialResearchQuotes } from "../scripts/valuation-research-partial-quotes.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { researchCloseFromChart, researchCloseUrl, type QuoteSecurity } from "../scripts/valuation-research-close-chart.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";

const testUrl = process.env.AMBER_TEST_POSTGRES_URL;
const session = { date: "2026-12-31", closeAt: "2026-12-31T21:00:00.000Z" };
const roster = Array.from({ length: 10 }, (_, index) => ({
  ticker: `T${index}`, exchange: "NASDAQ" as const, cik: String(index + 1), price: 20,
  priceAsOf: "2026-12-30", marketCap: 200,
}));
const source = "Yahoo Finance regular-session daily close, captured directly for valuation research";
function evidenceFor(issuer: QuoteSecurity, time: number, price = 20) {
  const chart = { meta: { symbol: issuer.ticker.replaceAll(".", "-"), exchangeName: "NMS",
    exchangeTimezoneName: "America/New_York", currency: "USD", instrumentType: "EQUITY",
    currentTradingPeriod: { regular: { start: Date.parse("2026-12-31T14:30:00Z") / 1000,
      end: Date.parse(session.closeAt) / 1000 } } },
  timestamp: [Date.parse("2026-12-31T20:59:00Z") / 1000],
  indicators: { quote: [{ close: [price], volume: [100] }] } };
  const bytes = Buffer.from(JSON.stringify({ chart: { result: [chart] } }));
  const quote = researchCloseFromChart(issuer, session, time, chart);
  assert.ok(quote);
  const stamp = new Date(time).toISOString();
  return { quote, url: researchCloseUrl(issuer, time), cutoffAt: stamp, requestedAt: stamp, receivedAt: stamp,
    responseSha256: sha256(bytes), responseBase64: bytes.toString("base64") };
}

test("partial attempts accumulate only the same frozen roster and withhold conflicting closes", { skip: !testUrl }, async (t) => {
  const url = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const database = `amber_partial_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${database}`);
  url.pathname = `/${database}`;
  const client = new Client({ connectionString: url.href });
  await client.connect();
  const oldUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  t.after(async () => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = oldUrl;
    await client.end();
    try { await admin.query(`drop database ${database}`); } finally { await admin.end(); }
  });
  const migration = readFileSync("drizzle/0036_valuation_research_partial_quotes.sql", "utf8");
  await client.query(migration);
  await client.query(migration);
  const now = Date.parse("2026-12-31T22:00:00.000Z");
  t.mock.method(Date, "now", () => now);
  const digest = researchQuoteRosterDigest(roster);
  assert.equal(digest, researchQuoteRosterDigest([...roster].reverse()));
  const otherDigest = researchQuoteRosterDigest(roster.map((item, i) => i ? item : { ...item, cik: "11" }));
  const first = roster.slice(0, 4).map((item) => evidenceFor(item, now - 120_000));
  const next = roster.slice(4, 9).map((item) => evidenceFor(item, now - 60_000));
  await savePartialResearchQuotes(session, digest, roster, first, now - 120_000);
  await savePartialResearchQuotes(session, digest, roster, first, now - 120_000);
  await savePartialResearchQuotes(session, digest, roster, next, now - 60_000);
  const saved = await loadPartialResearchQuotes(session, digest, roster, now);
  assert.equal(saved.length, 2);
  assert.deepEqual(await loadPartialResearchQuotes(session, otherDigest, roster, now), []);
  const snapshots = saved.map((entry) => ({ provenance: source, observedAt: entry.observedAt, quotes: entry.quotes }));
  const initial = mergeResearchQuoteAttempts(snapshots, roster, session);
  assert.equal(initial.accepted.size, 9);
  assert.equal(requireResearchQuoteCoverage({ provenance: source, observedAt: new Date(now).toISOString(),
    quotes: [...initial.accepted.values()] }, roster, session).size, 9);

  const retryRoster = roster.map((item) => ({ ...item, ticker: "X" + item.ticker }));
  const retryQuotes = retryRoster.map((item) => ({ ...item, priceAsOf: session.date, volume: 100, source }));
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const attempted: string[][] = [[], []];
  let run = 0;
  const loadQuotes = async () => ({ provenance: "Product fixture", observedAt: new Date(now).toISOString(),
    quotes: [retryQuotes[9]] });
  const fetchClose = async (issuer: { ticker: string }) => {
    attempted[run].push(issuer.ticker);
    const index = retryRoster.findIndex((item) => item.ticker === issuer.ticker);
    return run === 0 ? (index < 4 ? evidenceFor(retryRoster[index], now) : null) : evidenceFor(retryRoster[index], now);
  };
  await assert.rejects(loadScheduledResearchQuotes(calendar, session, () => retryRoster, { loadQuotes, fetchClose }),
    /verified 5\/10 closes/);
  run = 1;
  const retried = await loadScheduledResearchQuotes(calendar, session, () => retryRoster, { loadQuotes, fetchClose });
  assert.equal(retried.quotes.length, 10);
  assert.equal(retried.partialResearchQuotes?.rosterSha256, researchQuoteRosterDigest(retryRoster));
  assert.equal(retried.partialResearchQuotes?.attempts.length, 2);
  assert.deepEqual(attempted[1].sort(), retryRoster.slice(4, 9).map(({ ticker }) => ticker).sort());

  const networkRoster = roster.map((item) => ({ ...item, ticker: "Y" + item.ticker }));
  const networkQuotes = networkRoster.map((item) => ({ ...item, priceAsOf: session.date, volume: 100, source }));
  const networkSnapshot = async () => ({ provenance: "Product fixture", observedAt: new Date(now).toISOString(),
    quotes: [networkQuotes[9]] });
  const sourceBodies = new Map(networkRoster.slice(0, 9).map((item) =>
    [researchCloseUrl(item, now), Buffer.from(evidenceFor(item, now).responseBase64, "base64")]));
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const body = sourceBodies.get(String(input));
    assert.ok(body, "Unexpected network request in the synthetic quote capture.");
    return new Response(body);
  });
  const captured = await loadScheduledResearchQuotes(calendar, session, () => networkRoster, { loadQuotes: networkSnapshot });
  assert.equal(captured.quotes.length, 10);
  const originals = await loadPartialResearchQuotes(session, researchQuoteRosterDigest(networkRoster), networkRoster, now);
  assert.equal(originals.flatMap(({ evidence }) => evidence).length, 9);
  for (const item of originals.flatMap(({ evidence }) => evidence)) {
    assert.deepEqual(Buffer.from(item.responseBase64, "base64"), sourceBodies.get(item.url));
  }

  const changed = [evidenceFor(roster[0], now, 21)];
  await savePartialResearchQuotes(session, digest, roster, changed, now);
  const all = await loadPartialResearchQuotes(session, digest, roster, now);
  const merged = mergeResearchQuoteAttempts(all.map((entry) => ({ provenance: source, ...entry })), roster, session);
  assert.ok(merged.conflicts.has("T0"));
  assert.equal(merged.accepted.size, 8);
  assert.throws(() => requireResearchQuoteCoverage({ provenance: source, observedAt: new Date(now).toISOString(),
    quotes: [...merged.accepted.values()] }, roster, session), /verified 8\/10/);
  await assert.rejects(savePartialResearchQuotes(session, digest, roster, first, now + 1000), /observation/);
  const row = (await client.query<{ payload: Buffer; payload_sha256: string }>(
    "select payload,payload_sha256 from valuation_research_partial_quotes where roster_sha256=$1 limit 1", [digest])).rows[0];
  const tampered = JSON.parse(row.payload.toString("utf8"));
  tampered.evidence[0].responseBase64 = Buffer.from("modified source response").toString("base64");
  const payload = Buffer.from(encode(tampered));
  await client.query("update valuation_research_partial_quotes set payload=$1,payload_sha256=$2 where payload_sha256=$3",
    [payload, sha256(payload), row.payload_sha256]);
  await assert.rejects(loadPartialResearchQuotes(session, digest, roster, now), /source response changed/);
  await client.query("update valuation_research_partial_quotes set payload=$1,payload_sha256=$2 where payload_sha256=$3",
    [row.payload, row.payload_sha256, sha256(payload)]);
  await client.query("update valuation_research_partial_quotes set observed_at=observed_at + interval '1 second'");
  await assert.rejects(loadPartialResearchQuotes(session, digest, roster, now), /Expected values/);
});
