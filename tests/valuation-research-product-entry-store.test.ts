import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Client } from "pg";
import { packResearchArchive } from "../scripts/valuation-research-archive-store.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { retryHostedProductEntry } from "../scripts/valuation-research-hosted-product-entry-retry.ts";
import type { collectTargetedResearchQuotes } from "../scripts/valuation-research-close-fallback.ts";
import type { ProductQuoteSnapshot } from "../scripts/valuation-research-live-source.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { loadHostedProductEntryHead, loadHostedProductEntryRevision, saveHostedProductEntryRevision,
  verifyHostedProductEntryAccess } from "../scripts/valuation-research-product-entry-store.ts";
import { recordProspectiveEntries } from "../scripts/valuation-research-prospective.ts";

const testUrl = process.env.AMBER_TEST_POSTGRES_URL;
const quarter = { id: "2026q4", decision: { date: "2026-12-31", closeAt: "2026-12-31T21:00:00.000Z" },
  entry: { date: "2027-01-04", closeAt: "2027-01-04T21:00:00.000Z" } };
const observedBy = Date.parse("2027-01-06T10:00:00Z");

test("product entry revisions retain and replay the original archive and immutable source closure", { skip: !testUrl }, async (t) => {
  t.mock.method(Date, "now", () => observedBy);
  const url = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const database = `amber_entries_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${database}`);
  url.pathname = `/${database}`;
  const oldUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  const db = new Client({ connectionString: url.href });
  await db.connect();
  t.after(async () => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    await db.end();
    try { await admin.query(`drop database ${database}`); } finally { await admin.end(); }
  });
  for (let pass = 0; pass < 2; pass++) {
    for (const file of ["0020_valuation_research_archives.sql", "0021_valuation_research_checkpoint_stages.sql",
      "0023_valuation_research_source_objects.sql", "0036_valuation_research_partial_quotes.sql",
      "0037_valuation_research_product_entries.sql"]) {
      await db.query(readFileSync(`drizzle/${file}`, "utf8"));
    }
  }
  const directory = mkdtempSync(join(tmpdir(), "amber-product-entry-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const folders = { store: join(directory, "store"), ledger: join(directory, "ledger") };
  mkdirSync(join(folders.store, "objects"), { recursive: true });
  mkdirSync(join(folders.ledger, quarter.id), { recursive: true });
  const objects = new Map<string, Buffer>();
  const retain = (bytes: Buffer) => {
    const hash = sha256(bytes);
    objects.set(hash, bytes);
    writeFileSync(join(folders.store, "objects", hash), bytes);
    return hash;
  };
  const issuers = Array.from({ length: 2 }, (_, index) => ({ ticker: `T${index}`, exchange: "NASDAQ" as const,
    cik: String(index + 1), price: 100 + index, priceAsOf: quarter.entry.date, marketCap: 1000, volume: 100 }));
  const forecasts = issuers.map(({ ticker, cik }) => ({ ticker, securityId: `NASDAQ:${ticker}:${cik.padStart(10, "0")}` }));
  const portfolios = { selected: { intended: [{ securityId: forecasts[0].securityId, weight: 0.25 },
    { securityId: forecasts[1].securityId, weight: 0.75 }] } };
  const frozenForecasts = Buffer.from(forecasts.map(encode).join(""));
  const frozenPortfolios = Buffer.from(encode(portfolios));
  const unrelated = retain(Buffer.from("retained archived formation data"));
  const decisionManifest = Buffer.from(encode({ schemaVersion: 1, quarter, rosterSize: forecasts.length,
    preparedSha256: unrelated, modelInputsSha256: unrelated, quotesSha256: unrelated,
    artifacts: { forecasts: sha256(frozenForecasts), portfolios: sha256(frozenPortfolios) } }));
  const decisionManifestSha256 = sha256(decisionManifest);
  const listing = JSON.stringify({ fields: ["cik", "name", "ticker", "exchange"],
    data: issuers.map(({ ticker, cik }) => [Number(cik), "Fixture", ticker, "Nasdaq"]) });
  const makeAttempt = (selected: typeof issuers, recordedAt: string, partial = false) => {
    let partialResearchQuotes;
    if (partial) {
      const response = Buffer.from('{"chart":"original source"}');
      const partialAt = "2027-01-05T09:55:00.000Z";
      const raw = Buffer.from(encode({ schemaVersion: 1, session: quarter.entry.date, rosterSha256: "a".repeat(64),
        observedAt: partialAt, evidence: [{ receivedAt: partialAt, responseBase64: response.toString("base64"),
          responseSha256: sha256(response) }] }));
      const hash = retain(raw);
      partialResearchQuotes = { rosterSha256: "a".repeat(64), attempts: [{ sha256: hash, observedAt: partialAt }] };
    }
    const quotes = { provenance: "Fixture closes", observedAt: recordedAt, quotes: selected,
      listingDirectory: { source: "https://www.sec.gov/files/company_tickers_exchange.json", observedAt: recordedAt,
        sha256: sha256(listing), payload: listing }, ...(partialResearchQuotes ? { partialResearchQuotes } : {}) };
    const quoteEvidenceSha256 = retain(Buffer.from(encode(quotes)));
    return Buffer.from(JSON.stringify({ schemaVersion: 1, quarter: quarter.id, recordedAt, decisionManifestSha256,
      quoteEvidenceSha256, unfilledEvidenceSha256: null,
      ...recordProspectiveEntries(quarter, forecasts, portfolios, quotes, []) }, null, 2) + "\n");
  };
  const original = makeAttempt(issuers.slice(0, 1), "2027-01-04T21:30:00.000Z");
  const retry = makeAttempt(issuers.slice(1), "2027-01-05T10:00:00.000Z", true);
  const conflict = makeAttempt([{ ...issuers[1], price: 300 }], "2027-01-05T11:00:00.000Z");
  const retryQuote = JSON.parse(readObjectForFixture(retry, objects).toString("utf8")) as {
    partialResearchQuotes: { rosterSha256: string; attempts: { sha256: string; observedAt: string }[] };
  };
  for (const pin of retryQuote.partialResearchQuotes.attempts) {
    await db.query(`insert into valuation_research_partial_quotes (session_date,roster_sha256,payload_sha256,observed_at,payload)
      values ($1,$2,$3,$4,$5)`, [quarter.entry.date, retryQuote.partialResearchQuotes.rosterSha256,
      pin.sha256, pin.observedAt, objects.get(pin.sha256)]);
  }
  for (const [file, bytes] of [["manifest.json", decisionManifest], ["forecasts.jsonl", frozenForecasts],
    ["portfolios.json", frozenPortfolios], ["entry.json", original]] as const) {
    writeFileSync(join(folders.ledger, quarter.id, file), bytes);
  }
  for (const stage of ["decision", "entry"] as const) {
    const payload = packResearchArchive(folders, quarter.id, stage);
    await db.query(`insert into valuation_research_archives (cohort_key,stage,payload_sha256,payload_base64)
      values ($1,$2,$3,$4)`, [quarter.id, stage, sha256(payload), payload.toString("base64")]);
  }
  const readObject = (hash: string) => { const bytes = objects.get(hash); assert.ok(bytes); return bytes; };
  const initial = { quarter, decisionManifestSha256, decisionManifest, frozenForecasts, frozenPortfolios,
    originalEntrySha256: sha256(original), original, attempts: [] as Buffer[], readObject, observedBy };
  await verifyHostedProductEntryAccess();
  assert.equal(await loadHostedProductEntryHead(quarter.id, observedBy), null);
  const root = await saveHostedProductEntryRevision(initial, null);
  assert.equal(root.status, "stored");
  assert.equal((await saveHostedProductEntryRevision(initial, null)).status, "already-stored");
  assert.equal(root.receipt.coverage.selected.unresolvedWeight, 0.75);
  await assert.rejects(saveHostedProductEntryRevision({ ...initial, attempts: [retry] }, "f".repeat(64)), /parent.*missing/);
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const retrySnapshot = JSON.parse(readObjectForFixture(retry, objects).toString("utf8")) as ProductQuoteSnapshot;
  const collector = async (_calendar: typeof calendar, _session: typeof quarter.entry,
    _roster: Parameters<typeof collectTargetedResearchQuotes>[2],
    targetTickers: readonly string[]) => {
    assert.deepEqual(targetTickers, ["T1"]);
    const partial = retrySnapshot.partialResearchQuotes!;
    return { status: "targeted-entry-quotes" as const, snapshot: retrySnapshot,
      objects: new Map(partial.attempts.map(({ sha256: hash }) => [hash, readObject(hash)])), conflicts: [] };
  };
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  let readers = 0;
  const loadHead = async () => {
    const value = await loadHostedProductEntryHead(quarter.id, observedBy);
    if (++readers === 2) release();
    await barrier;
    return value;
  };
  const [first, duplicate] = await Promise.all([
    retryHostedProductEntry(initial, calendar, issuers, { collect: collector, loadHead }),
    retryHostedProductEntry(initial, calendar, issuers, { collect: collector, loadHead }),
  ]);
  assert.equal(first.status, "product-entry-revised");
  assert.equal(duplicate.status, "product-entry-revised");
  if (first.status !== "product-entry-revised" || duplicate.status !== "product-entry-revised") return;
  assert.equal(first.revisionSha256, duplicate.revisionSha256);
  assert.equal(first.coverage.selected.unresolvedWeight, 0);
  const earlier = await loadHostedProductEntryRevision(quarter.id, root.sha256, observedBy);
  const head = await loadHostedProductEntryHead(quarter.id, observedBy);
  assert.equal(earlier?.receipt.coverage.selected.unresolvedWeight, 0.75);
  assert.deepEqual(earlier?.ancestry, [sha256(original)]);
  assert.equal(head?.sha256, first.revisionSha256);
  assert.deepEqual(head?.ancestry, [sha256(original), root.sha256]);
  assert.equal(head?.input.attempts.length, 1);
  assert.equal((await retryHostedProductEntry(initial, calendar, issuers,
    { collect: async () => { throw new Error("Resolved entries must not be retried"); } })).status,
  "no-retryable-product-entries");
  await assert.rejects(saveHostedProductEntryRevision({ ...initial, attempts: [conflict] }, root.sha256),
    /different successor/);
  assert.equal((await db.query("select count(*) as n from valuation_research_product_entries")).rows[0].n, "2");
  const referenced = JSON.parse(retry.toString("utf8")).quoteEvidenceSha256 as string;
  const bad = gzipSync(Buffer.from("altered original"));
  await db.query("update valuation_research_source_objects set gzip_sha256=$1,gzip_base64=$2 where source_sha256=$3",
    [sha256(bad), bad.toString("base64"), referenced]);
  await assert.rejects(loadHostedProductEntryHead(quarter.id, observedBy), /source object changed/);
  await assert.rejects(saveHostedProductEntryRevision({ ...initial, attempts: [retry, conflict] }, first.revisionSha256),
    /source object changed/);
});

function readObjectForFixture(attempt: Buffer, objects: Map<string, Buffer>) {
  const { quoteEvidenceSha256 } = JSON.parse(attempt.toString("utf8")) as { quoteEvidenceSha256: string };
  const bytes = objects.get(quoteEvidenceSha256);
  assert.ok(bytes);
  return bytes;
}
