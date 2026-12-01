import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { completedDailyCloses, type YahooChartResult } from "./sync-prices.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { captureSecListingDirectory, productQuoteListingCheck, publicCloseListingFile,
  type ListingDirectory } from "./valuation-research-live-source.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";

type QuoteRow = { size: string; securityId: string; ticker: string; cik: string; status: string;
  quote: { close: string; minimumReportedVolume?: string; reportedVolume?: number } | null };
type ShareRow = { cik: string; ticker: string; securityId: string; status: string; exactPeriodEnd: string;
  filedVenues: [string]; shareRecords: [[string, number]] };
type Chart = YahooChartResult & { meta?: { symbol?: string; exchangeName?: string };
  events?: { splits?: Record<string, { date?: unknown; numerator?: unknown; denominator?: unknown }> } };
type Receipt = { decision: { date: string; closeAt: string }; [field: string]: unknown };

const [sources, mode, output, basis, previousAttempts, listingFlag, ...extra] = process.argv.slice(2);
assert.ok(sources && output && (mode === "collect" || mode === "replay") && (basis === undefined || basis === "official"),
  "Supply the private source directory, collect or replay, a new cross-check ledger path, and optionally the official basis.");
assert.ok(previousAttempts === undefined || mode === "collect" && basis === "official",
  "Previous attempts can supply immutable charts to an official collection.");
assert.ok(!extra.length && (listingFlag === undefined || listingFlag === "--verify-listings" && previousAttempts),
  "Live listing verification requires an official collection attempt.");
const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const shareReceipt = JSON.parse(readFileSync(join(sources, "share-intake.json"), "utf8")) as Receipt;
const { date, closeAt } = calendar.session(shareReceipt.decision.date);
const dayMs = 86_400_000;
const shareFile = "share-intake.json";
const ctaFile = "cta-intake.json";
const nasdaqFile = "nasdaq-intake.json";
const exchangeCodes: Record<string, string[]> = { NYSE: ["NYQ"], NASDAQ: ["NMS", "NGM", "NCM"] };
const shaBySource: Record<string, string> = {};
const listingFile = publicCloseListingFile;
const listingPath = join(sources, listingFile);
if (listingFlag && !existsSync(listingPath)) {
  assert.ok(Date.now() > Date.parse(closeAt), "Capture listing evidence after the scheduled exchange close.");
  writeFileSync(listingPath, encode(await captureSecListingDirectory()), { flag: "wx" });
}
const listingBytes = existsSync(listingPath) ? readFileSync(listingPath) : null;
const listingDirectory = listingBytes ? JSON.parse(listingBytes.toString("utf8")) as ListingDirectory : undefined;
const confirmListing = productQuoteListingCheck({ observedAt: closeAt, listingDirectory });
if (listingBytes) shaBySource[listingFile] = sha256(listingBytes);

function pinnedRows<T>(receiptFile: string, ledgerFile: string, field: string) {
  const receiptBytes = readFileSync(join(sources, receiptFile));
  const receipt = JSON.parse(receiptBytes.toString("utf8")) as Receipt;
  assert.deepEqual(receipt.decision, { date, closeAt });
  const bytes = readFileSync(join(sources, ledgerFile));
  assert.equal(sha256(bytes), receipt[field], ledgerFile);
  shaBySource[receiptFile] = sha256(receiptBytes);
  return { rows: JSON.parse(bytes.toString("utf8")) as T[], receipt };
}

const shares = pinnedRows<ShareRow>(shareFile, "share-ledger.json", "outputLedgerSha256");
const cta = pinnedRows<QuoteRow>(ctaFile, "cta-ledger.json", "quoteLedgerSha256");
const nasdaq = pinnedRows<QuoteRow>(nasdaqFile, "nasdaq-ledger.json", "quoteLedgerSha256");
assert.equal(cta.receipt.shareReceiptSha256, shaBySource[shareFile]);
const minimumNotional = Number(cta.receipt.minimumDailyNotionalUsd);
assert.ok(minimumNotional === cta.receipt.minimumDailyNotionalUsd && (minimumNotional === 0 || minimumNotional === 1_000_000));
assert.equal(nasdaq.receipt.ctaReceiptSha256, shaBySource[ctaFile]);
const nasdaqOfficial = basis === "official"
  ? pinnedRows<QuoteRow>("nasdaq-official-intake.json", "nasdaq-official-ledger.json", "quoteLedgerSha256") : null;
if (nasdaqOfficial) {
  assert.equal(nasdaqOfficial.receipt.displayVolumeReceiptSha256, shaBySource[nasdaqFile]);
  assert.equal(nasdaqOfficial.receipt.ctaReceiptSha256, shaBySource[ctaFile]);
}
const market = [
  ...cta.rows.filter(({ status }) => status === "cta-primary-close-and-liquidity-verified"),
  ...(nasdaqOfficial
    ? nasdaqOfficial.rows.filter(({ status }) => status === "official-close-and-display-volume")
    : nasdaq.rows.filter(({ status }) => status === "display-close-and-liquidity-only")),
];
assert.equal(new Set(market.map(({ securityId }) => securityId)).size, market.length);
const quoteById = new Map(market.map((row) => [row.securityId, row]));
const directory = join(sources, "yahoo-share-continuity-" + date);
if (mode === "collect") mkdirSync(directory, { recursive: true });
const entries = shares.rows.filter(({ securityId }) => quoteById.has(securityId));
const dayAfter = (Date.parse(date) + dayMs) / 1_000;
let lastStart = 0;
let pause = false;

const retainedCharts = new Map<string, { path: string; digest: string }>();
const chartKey = (id: string, endpoint: string, close: string) => JSON.stringify([id, endpoint, close]);
if (previousAttempts) {
  const attempts = readdirSync(previousAttempts, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of attempts) {
    if (!entry.isDirectory() || !/^attempt-[a-zA-Z0-9]+$/.test(entry.name)) continue;
    const attempt = resolve(previousAttempts, entry.name);
    if (attempt === resolve(sources)) continue;
    const receiptFile = join(attempt, "quote-crosscheck-official-intake.json");
    const ledgerFile = join(attempt, "quote-crosscheck-official-ledger.json");
    if (!existsSync(receiptFile) || !existsSync(ledgerFile)) continue;
    type PriorRow = QuoteRow & { endpoint: string; sourceSha256: string };
    let prior: PriorRow[];
    try {
      const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as Receipt;
      if (receipt.decision.date !== date || receipt.decision.closeAt !== closeAt) continue;
      const bytes = readFileSync(ledgerFile);
      assert.equal(sha256(bytes), receipt.ledgerSha256);
      prior = JSON.parse(bytes.toString("utf8")) as PriorRow[];
      assert.ok(Array.isArray(prior));
    } catch {
      console.error(`Could not verify a prior quote cross-check in ${attempt}. This collection will use other verified charts or request fresh data.`);
      continue;
    }
    for (const row of prior) {
      if (row.status !== "public-closes-agree-no-split-reported") continue;
      assert.match(row.securityId, /^ISIN:[A-Z0-9]+$/);
      assert.match(row.sourceSha256, /^[a-f0-9]{64}$/);
      assert.ok(row.quote?.close && row.endpoint);
      const key = chartKey(row.securityId, row.endpoint, row.quote.close);
      const path = join(attempt, `yahoo-share-continuity-${date}`, row.securityId.replace(":", "-") + ".json");
      if (!retainedCharts.has(key)) retainedCharts.set(key, { path, digest: row.sourceSha256 });
    }
  }
}

async function check(row: ShareRow) {
  const quote = quoteById.get(row.securityId)!;
  const [shareDate] = row.shareRecords[0];
  assert.ok(row.status === "verified-single-class-cover" && quote.cik === row.cik && quote.ticker === row.ticker && shareDate <= date);
  if (!confirmListing({ ticker: row.ticker, exchange: row.filedVenues[0], cik: row.cik })) {
    return { securityId: row.securityId, size: quote.size, ticker: row.ticker, cik: row.cik,
      status: "crosscheck-listed-identity-unverified", quote: null, sourceSha256: null };
  }
  const start = [shareDate, row.exactPeriodEnd].sort()[0];
  const symbol = row.ticker.replaceAll(".", "-");
  assert.match(symbol, /^[A-Z0-9-]+$/);
  const query = new URLSearchParams({ period1: String(Date.parse(start) / 1_000), period2: String(dayAfter), interval: "1d", events: "splits" });
  const endpoint = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?${query}`;
  const path = join(directory, row.securityId.replace(":", "-") + ".json");
  assert.match(row.securityId, /^ISIN:[A-Z0-9]+$/);
  const retained = retainedCharts.get(chartKey(row.securityId, endpoint, quote.quote!.close));
  if (retained && !existsSync(path)) {
    if (existsSync(retained.path) && sha256(readFileSync(retained.path)) === retained.digest) {
      linkSync(retained.path, path);
      assert.equal(sha256(readFileSync(path)), retained.digest);
    } else {
      console.error(`The retained chart for ${row.securityId} no longer matches its receipt. Requesting the dated chart again.`);
    }
  }
  if (mode === "collect" && !existsSync(path) && !pause) {
    const nextStart = Math.max(Date.now(), lastStart + 425);
    lastStart = nextStart;
    await new Promise((ready) => setTimeout(ready, nextStart - Date.now()));
    if (!pause) {
      try {
        const response = await fetch(endpoint, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)", Accept: "application/json" },
          signal: AbortSignal.timeout(12_000),
        });
        if (response.status === 403 || response.status === 429) pause = true;
        if (response.ok) {
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length <= 512_000) writeFileSync(path, bytes, { flag: "wx" });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code) throw error;
        // A later research run can retry an unavailable response.
      }
    }
  }
  const rowSummary = { ...quote, checkedFrom: start, endpoint };
  if (!existsSync(path)) return { ...rowSummary, status: "crosscheck-response-unavailable", sourceSha256: null };
  const raw = readFileSync(path);
  const result = { ...rowSummary, sourceSha256: sha256(raw) };
  let chart: Chart | undefined;
  try {
    chart = (JSON.parse(raw.toString("utf8")) as { chart?: { result?: Chart[] } }).chart?.result?.[0];
  } catch {
    return { ...result, status: "invalid-crosscheck-response" };
  }
  if (!chart || chart.meta?.symbol !== symbol || chart.meta.exchangeTimezoneName !== "America/New_York" ||
      !exchangeCodes[row.filedVenues[0]]?.includes(chart.meta.exchangeName ?? "")) {
    return { ...result, status: "crosscheck-listed-identity-unverified" };
  }
  const splits = Object.values(chart.events?.splits ?? {});
  if (splits.length) return { ...result, status: "split-requires-issuer-reconciliation", splits };
  const closes = completedDailyCloses(chart, dayAfter + 12 * 3_600);
  const first = closes[0];
  const [target, duplicate] = closes.filter((session) => session.date === date);
  if (!first || first.date < start || Date.parse(first.date) - Date.parse(start) > 7 * dayMs ||
      !target?.volume || duplicate || closes.some((session) => session.date > date)) {
    return { ...result, status: "incomplete-crosscheck-window" };
  }
  if (target.price !== Number(Number(quote.quote!.close).toFixed(2))) {
    return { ...result, status: "crosscheck-close-disagrees", independentClose: target.price };
  }
  const volume = Math.min(target.volume, Number(quote.quote!.minimumReportedVolume ?? quote.quote!.reportedVolume));
  if (volume * Number(quote.quote!.close) < minimumNotional) return { ...result, status: "crosscheck-below-liquidity-floor" };
  return {
    ...result, status: "public-closes-agree-no-split-reported",
    quote: { close: quote.quote!.close, minimumReportedVolume: String(volume) },
  };
}

let next = 0;
const rows: Awaited<ReturnType<typeof check>>[] = [];
await Promise.all(Array.from({ length: 5 }, async () => {
  while (next < entries.length) {
    const index = next++;
    rows[index] = await check(entries[index]);
  }
}));
assert.ok(Date.now() > Date.parse(closeAt));
const bytes = encode(rows);
writeFileSync(output, bytes, { flag: "wx" });
console.log(JSON.stringify({
  schemaVersion: 1, decision: { date, closeAt }, shaBySource, ledgerSha256: sha256(bytes),
  coverage: Object.fromEntries([...Map.groupBy(rows, ({ size }) => size)].map(([size, group]) => [size,
    Object.fromEntries([...Map.groupBy(group, ({ status }) => status)].map(([status, matched]) => [status, matched.length]))])),
  limit: "The independent daily chart checks the regular close and reported splits from the older filing or share count through the session. Live use requires a refreshed cutoff and the intended production source policy.",
}, null, 2));
