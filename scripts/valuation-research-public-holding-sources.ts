import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { exchangeDate } from "../src/lib/market-price.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { mergePublicEntryAttempts, readPublicShadowEntryAttempts } from "./valuation-research-public-shadow-entry-merge.ts";
import { loadPublicShadowRegistration } from "./valuation-research-public-shadow-registration.ts";
import { isDate, type ExchangeSession } from "./valuation-research-time.ts";
import { completedDailyCloses, type YahooChartResult } from "./sync-prices.ts";

const day = 86_400_000;
const marketVenues: Record<string, string[]> = { NYSE: ["NYQ"], NASDAQ: ["NMS", "NGM", "NCM"] };
type EntryStatus = ReturnType<typeof mergePublicEntryAttempts>["entries"][number]["status"];
type Holding = {
  securityId: string; issuerId: string | null; ticker: string; exchange: string; size: string | null; classId: string | null;
};
export type HoldingSourceRoster = {
  scope: { quarter: string; decision: ExchangeSession; entry: ExchangeSession };
  selected: Holding[];
  portfolios: Readonly<Record<string, { intended: readonly { securityId: string; weight: number }[] }>>;
  decisionSha256: string; entrySha256: string; entryAttemptSha256: string[]; portfolioSecurities: number;
  entryStatuses?: Readonly<Record<string, EntryStatus>>;
};
type Forecast = { shareholderIrrPct: number | null };
type ForecastRow = Omit<Holding, "classId"> & {
  quote: { status: string; price: number | null; quoteDate: string | null } | null;
  legacy: Forecast | null; incumbent: Forecast | null; checkout: Forecast | null;
};
type Source = "chart" | "dividends";
export const holdingDividendHistoryBasis = "reported-table-rows";
type Pin = { url: string; observedAt: string; sha256: string; gzipBase64: string };
type Window = { from: string; through: string; sessions: string[] };
type Chart = YahooChartResult & { meta?: { symbol?: string; exchangeName?: string };
  events?: { dividends?: Record<string, { date: number; amount: number }>;
    splits?: Record<string, { date: number; numerator: number; denominator: number }>;
    capitalGains?: Record<string, { date: number; amount: number }> } };
type Dividend = { exOrEffDate: string; type: string; amount: string; currency: string; paymentDate?: string };
const read = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

export function saveHoldingFile(directory: string, name: string, data: unknown) {
  const stage = mkdtempSync(join(directory, ".holding-"));
  try {
    const file = join(stage, "record.json");
    writeFileSync(file, encode(data), { flag: "wx", mode: 0o600 });
    linkSync(file, join(directory, name));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function readHoldingSourceRoster(archive: string, calendar: ReturnType<typeof readProspectiveCalendar>,
  wanted?: readonly string[], includeReturnForecasts = false) {
  const scope = loadPublicShadowRegistration(calendar, archive);
  const folder = join(archive, "decision", "steps", "forecast");
  const bytes = readFileSync(join(folder, "decision-forecast-ledger.json"));
  const hash = sha256(bytes);
  const receipt = read<{ forecastLedgerSha256: string; frozenAt: string }>(join(folder, "decision-forecast-intake.json"));
  assert.equal(receipt.forecastLedgerSha256, hash);
  const forecast = JSON.parse(bytes.toString("utf8")) as {
    rows: ForecastRow[]; inputLookups: Record<string, { isin: string }>;
    freeze: { shadowRegistrationSha256: string; frozenAt: string };
  };
  assert.equal(forecast.freeze.shadowRegistrationSha256, sha256(scope.primaryBytes));
  assert.equal(receipt.frozenAt, forecast.freeze.frozenAt);
  assert.ok(Date.parse(receipt.frozenAt) > Date.parse(scope.decision.closeAt) &&
    Date.parse(receipt.frozenAt) < Date.parse(scope.entry.closeAt));
  const execution = mergePublicEntryAttempts(readPublicShadowEntryAttempts(join(archive, "entry"), hash, wanted && new Set(wanted)));
  if (wanted) assert.deepEqual(execution.sourceAttemptSha256, wanted);
  const entrySha256 = sha256(encode(execution));
  assert.deepEqual(execution.decision, scope.decision);
  assert.deepEqual(execution.entry, scope.entry);
  const byId = new Map(forecast.rows.map((row) => [row.securityId, row]));
  const intended = new Set(Object.values(execution.portfolios).flatMap(({ intended }) => intended.map(({ securityId }) => securityId)));
  assert.equal(intended.size, execution.entries.length);
  assert.deepEqual(new Set(execution.entries.map(({ securityId }) => securityId)), intended);
  const requested = new Map(execution.entries.map(({ securityId, ticker }) => [securityId, ticker]));
  if (includeReturnForecasts) {
    for (const row of forecast.rows) {
      if (!requested.has(row.securityId) && row.quote?.status === "fresh" && row.quote.quoteDate === scope.decision.date &&
          row.quote.price !== null && row.quote.price > 0 &&
          [row.legacy, row.incumbent, row.checkout].some((forecast) => Number.isFinite(forecast?.shareholderIrrPct))) {
        requested.set(row.securityId, row.ticker);
      }
    }
  }
  const selected = [...requested].map(([securityId, ticker]) => {
    const row = byId.get(securityId);
    const classId = forecast.inputLookups[securityId]?.isin;
    assert.ok(row?.issuerId && /^\d{10}$/.test(row.issuerId) && row.ticker === ticker && classId && marketVenues[row.exchange]);
    assert.match(row.ticker, /^[A-Z0-9]+(?:[.-][A-Z0-9]+)?$/);
    const { issuerId, exchange, size } = row;
    return { securityId, ticker, issuerId, exchange, size, classId };
  });
  return { scope, selected, portfolios: execution.portfolios, decisionSha256: hash, entrySha256,
    entryAttemptSha256: execution.sourceAttemptSha256, portfolioSecurities: intended.size,
    entryStatuses: Object.fromEntries(execution.entries.map(({ securityId, status }) => [securityId, status])) };
}

function requests(holding: Holding, { from, through }: Window) {
  const symbol = holding.ticker.replace(".", "-");
  const query = new URLSearchParams({ period1: String(Date.parse(from) / 1000),
    period2: String((Date.parse(through) + day) / 1000), interval: "1d", events: "div,splits,capitalGains" });
  return {
    chart: `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?${query}`,
    dividends: `https://api.nasdaq.com/api/quote/${holding.ticker}/dividends?assetclass=stocks`,
  };
}

export function holdingSourceFetcher() {
  const lastStart = { chart: 0, dividends: 0 };
  const paused = new Set<Source>();
  return async (source: Source, url: string) => {
    if (paused.has(source)) return null;
    const start = Math.max(Date.now(), lastStart[source] + 500);
    lastStart[source] = start;
    await delay(start - Date.now());
    if (paused.has(source)) return null;
    const headers: Record<string, string> = source === "chart" ? { "User-Agent": "Mozilla/5.0", Accept: "application/json" } :
      { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        Accept: "application/json, text/plain, */*", Origin: "https://www.nasdaq.com", Referer: "https://www.nasdaq.com/" };
    const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (response?.status === 403 || response?.status === 429 || response?.headers.has("retry-after")) paused.add(source);
    if (response?.ok) {
      const raw = await response.arrayBuffer().then((payload) => Buffer.from(payload)).catch(() => null);
      if (raw?.length && raw.length <= 512_000) return raw;
    } else await response?.body?.cancel();
    return null;
  };
}

function dividendRows(raw: unknown) {
  const response = raw as { status?: { rCode?: number }; data?: { dividends?: { rows?: Dividend[] | null } } } | null;
  const rows = response?.data?.dividends?.rows;
  if (response?.status?.rCode !== 200) return undefined;
  if (rows === null || Array.isArray(rows) && rows.every((row) => row && typeof row === "object")) return rows;
  return undefined;
}

function canRetainResponse(source: Source, ticker: string, raw: Buffer) {
  try {
    const data = JSON.parse(raw.toString("utf8"));
    if (source === "dividends") return dividendRows(data) !== undefined;
    const chart = data?.chart;
    const result = chart?.result?.[0];
    return !chart?.error && result?.meta?.symbol === ticker.replace(".", "-") &&
      Array.isArray(result.timestamp) && Array.isArray(result.indicators?.quote);
  } catch {
    return false;
  }
}

export function holdingSourceReader(directory: string, lastClose: number, fetchSource?: ReturnType<typeof holdingSourceFetcher>,
  wanted?: ReadonlyMap<string, string>, observedBy?: number) {
  const sourceNames = wanted ? [...wanted.keys()] : existsSync(directory) ? readdirSync(directory) : [];
  const revisedDividendFiles = new Map<string, string>();
  for (const name of sourceNames) {
    const ticker = /^dividends-([A-Z0-9]+(?:[.-][A-Z0-9]+)?)\.R[a-f0-9]{64}\.json$/.exec(name)?.[1];
    if (!ticker) continue;
    assert.ok(!revisedDividendFiles.has(ticker), "A report cannot pin competing dividend responses.");
    revisedDividendFiles.set(ticker, name);
  }
  async function observe(source: Source, ticker: string, url: string) {
    const original = `${source}-${ticker}.json`;
    let name = source === "dividends" ? revisedDividendFiles.get(ticker) ?? original : original;
    let path = join(directory, name);
    const existed = existsSync(path);
    if (wanted && !wanted.has(name)) return null;
    if (!existed && fetchSource) {
      const raw = await fetchSource(source, url);
      if (raw && canRetainResponse(source, ticker, raw)) {
        const pin: Pin = { url, observedAt: new Date(Date.now()).toISOString(), sha256: sha256(raw), gzipBase64: gzipSync(raw).toString("base64") };
        saveHoldingFile(directory, name, pin);
      }
    }
    if (!existsSync(path) && !wanted) return null;
    let { url: observedUrl, observedAt, sha256: digest, gzipBase64 } = read<Pin>(path);
    assert.equal(observedUrl, url);
    if (wanted) assert.equal(digest, wanted.get(name));
    assert.ok(Date.parse(observedAt) >= lastClose && Date.parse(observedAt) <= (observedBy ?? Date.now()));
    const raw = gunzipSync(Buffer.from(gzipBase64, "base64"));
    assert.equal(sha256(raw), digest);
    let data: unknown;
    try {
      data = JSON.parse(raw.toString("utf8"));
    } catch {
      data = null;
    }
    // Keep a previously archived null response intact, but allow a later
    // successful response to coexist under its content digest.
    if (existed && !wanted && fetchSource && source === "dividends" && dividendRows(data) === null) {
      const next = await fetchSource(source, url);
      if (next && canRetainResponse(source, ticker, next) && Array.isArray(dividendRows(JSON.parse(next.toString("utf8"))))) {
        const pin: Pin = { url, observedAt: new Date(Date.now()).toISOString(), sha256: sha256(next), gzipBase64: gzipSync(next).toString("base64") };
        name = `${source}-${ticker}.R${pin.sha256}.json`;
        path = join(directory, name);
        if (!existsSync(path)) saveHoldingFile(directory, name, pin);
        ({ url: observedUrl, observedAt, sha256: digest, gzipBase64 } = read<Pin>(path));
        assert.equal(observedUrl, url);
        assert.ok(Date.parse(observedAt) >= lastClose && Date.parse(observedAt) <= (observedBy ?? Date.now()));
        const stored = gunzipSync(Buffer.from(gzipBase64, "base64"));
        assert.equal(sha256(stored), digest);
        data = JSON.parse(stored.toString("utf8"));
      }
    }
    return { sha256: digest, observedAt, data, ...(name !== original ? { name } : {}) };
  }
  const inFlight = new Map<string, ReturnType<typeof observe>>();
  return (source: Source, ticker: string, url: string) => {
    const key = `${source}:${ticker}`;
    const prior = inFlight.get(key);
    if (prior) return prior;
    const observation = observe(source, ticker, url);
    inFlight.set(key, observation);
    return observation;
  };
}

function chartLeads(holding: Holding, window: Window, raw: unknown) {
  const data = (raw as { chart?: { error?: object | null; result?: Chart[] } } | null)?.chart;
  const chart = data?.result?.[0];
  if (data?.error || !chart || chart.meta?.symbol !== holding.ticker.replace(".", "-") ||
      !marketVenues[holding.exchange]?.includes(chart.meta.exchangeName ?? "") ||
      chart.meta.currency !== "USD" || chart.meta.instrumentType !== "EQUITY" ||
      chart.meta.exchangeTimezoneName !== "America/New_York") return null;
  const after = Date.parse(window.through) + 2 * day;
  const closes = completedDailyCloses(chart, after / 1000).filter(({ date, volume }) =>
    date >= window.from && date <= window.through && volume && volume > 0);
  const dates = closes.map(({ date }) => date);
  const distinct = new Set(dates);
  const within = (seconds: number) => {
    const date = Number.isFinite(seconds) ? exchangeDate(seconds * 1000) : null;
    return date && date >= window.from && date <= window.through ? date : null;
  };
  const events = Object.entries(chart.events ?? {}).flatMap(([kind, payload]) =>
    Object.values(payload ?? {}).flatMap((value) => {
      const event = value as { date?: number; amount?: number; numerator?: number; denominator?: number };
      const date = within(event.date ?? NaN);
      return date ? [{ kind, date, amount: event.amount ?? null, numerator: event.numerator ?? null,
        denominator: event.denominator ?? null }] : [];
    })).sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
  return { closeSessions: distinct.size, missingSessions: window.sessions.filter((date) => !distinct.has(date)),
    completeCloseLead: dates.length === window.sessions.length && window.sessions.every((date, index) => dates[index] === date),
    terminalCloseLead: closes.find(({ date }) => date === window.sessions.at(-1))?.price ?? null, events };
}

function calendarDate(value: string | undefined) {
  const [month, day, year] = value?.split("/") ?? [];
  const date = `${year}-${month}-${day}`;
  return isDate(date) ? date : null;
}

function dividendLeads(window: Window, raw: unknown, requireDividendRows: boolean) {
  const rows = dividendRows(raw);
  if (rows === undefined || rows === null && requireDividendRows) return null;
  return (rows ?? []).flatMap((row) => {
    const date = calendarDate(row.exOrEffDate);
    if (!date || date < window.from || date > window.through) return [];
    const amount = /^\$[0-9,.]+$/.test(row.amount) ? Number(row.amount.slice(1).replaceAll(",", "")) : NaN;
    return [{ date, type: row.type, usdCash: row.type === "Cash" && row.currency === "USD" && amount > 0 ? amount : null,
      paymentDate: calendarDate(row.paymentDate) }];
  }).sort((a, b) => a.date.localeCompare(b.date));
}

function counts(rows: Awaited<ReturnType<typeof observeHolding>>[], requireDividendRows: boolean) {
  return {
    securities: rows.length,
    chart: rows.filter(({ chart }) => chart).length,
    completeCloseLeads: rows.filter(({ chart }) => chart?.completeCloseLead).length,
    dividendHistory: rows.filter(({ dividends }) => dividends).length,
    ...(requireDividendRows ? { nullNasdaqDividendTables: rows.filter(({ nasdaqReturnedNull }) => nasdaqReturnedNull).length } : {}),
    dualSources: rows.filter(({ chart, dividends }) => chart && dividends).length,
    cashLeadsAgreed: rows.reduce((sum, row) => sum + row.cashLeads.filter(({ status }) => status === "amount-agrees").length, 0),
    cashLeadsForReview: rows.reduce((sum, row) => sum + row.cashLeads.filter(({ status }) => status === "review").length, 0),
    chartOnlyCashLeads: rows.reduce((sum, row) => sum + row.cashLeads.filter(({ reported }) => !reported.length).length, 0),
    chartSplitLeads: rows.reduce((sum, { chart }) => sum + (chart?.events.filter(({ kind }) => kind === "splits").length ?? 0), 0),
  };
}

async function observeHolding(holding: Holding, window: Window, readSource: ReturnType<typeof holdingSourceReader>,
  requireDividendRows: boolean) {
  if (!/^[A-Z0-9]+(?:[.-][A-Z0-9]+)?$/.test(holding.ticker)) {
    return { ...holding, chart: null, dividends: null, cashLeads: [], chartSha256: null, dividendSha256: null };
  }
  const urls = requests(holding, window);
  const [chartRecord, dividendRecord] = await Promise.all([
    readSource("chart", holding.ticker, urls.chart), readSource("dividends", holding.ticker, urls.dividends),
  ]);
  const chart = chartLeads(holding, window, chartRecord?.data);
  const dividends = dividendLeads(window, dividendRecord?.data, requireDividendRows);
  const chartCash = chart?.events.filter(({ kind }) => kind === "dividends") ?? [];
  const dates = new Set([...chartCash.map(({ date }) => date), ...(dividends ?? []).map(({ date }) => date)]);
  const cashLeads = [...dates].sort().map((date) => {
    const left = chartCash.filter((row) => row.date === date);
    const right = (dividends ?? []).filter((row) => row.date === date);
    const amount = right[0]?.usdCash;
    const status = left.length === 1 && right.length === 1 && left[0].amount !== null && amount !== null && amount !== undefined &&
      Math.abs(left[0].amount - amount) <= 0.000500001 ? "amount-agrees" : "review";
    return { date, chartAmounts: left.map(({ amount }) => amount), reported: right, status };
  });
  return { ...holding, chart, dividends, cashLeads, chartSha256: chartRecord?.sha256 ?? null, dividendSha256: dividendRecord?.sha256 ?? null,
    ...(dividendRecord?.name ? { dividendFile: dividendRecord.name } : {}),
    ...(requireDividendRows && dividendRows(dividendRecord?.data) === null ? { nasdaqReturnedNull: true } : {}) };
}

export function holdingSourceWindow(calendar: ReturnType<typeof readProspectiveCalendar>, from: string, through: string) {
  assert.ok(isDate(from) && isDate(through) && from <= through && Date.parse(through) - Date.parse(from) <= 62 * day);
  const sessions = calendar.sessionsBetween(from, through);
  const lastClose = Date.parse(sessions.at(-1)?.closeAt ?? "");
  assert.ok(lastClose < Date.now());
  return { from, through, sessions: sessions.map(({ date }) => date), lastClose };
}

function holdingSourceManifest(roster: HoldingSourceRoster, window: Window, mode: "collect" | "rehearse") {
  const { scope, decisionSha256, entrySha256 } = roster;
  const { from, through, sessions } = window;
  if (mode === "collect") assert.ok(from >= scope.decision.date && Date.now() >= Date.parse(scope.entry.closeAt),
    "Live holding evidence starts on or after formation and collection follows the registered entry close.");
  return { schemaVersion: 1, mode, quarter: scope.quarter, decisionSha256, entrySha256, from, through, sessions };
}

export async function buildHoldingSourceReport(roster: HoldingSourceRoster, window: Window,
  mode: "collect" | "rehearse", reader: ReturnType<typeof holdingSourceReader>,
  dividendHistoryBasis?: typeof holdingDividendHistoryBasis) {
  const requireDividendRows = dividendHistoryBasis === holdingDividendHistoryBasis;
  const manifest = holdingSourceManifest(roster, window, mode);
  const { selected, portfolios } = roster;
  let next = 0;
  const rows: Awaited<ReturnType<typeof observeHolding>>[] = [];
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (next < selected.length) {
      const index = next++;
      rows[index] = await observeHolding(selected[index], window, reader, requireDividendRows);
    }
  }));
  const byId = new Map(rows.map((row) => [row.securityId, row]));
  const groups = Object.fromEntries([...Map.groupBy(rows, ({ size }) => size ?? "unclassified")].map(([key, group]) => [key, counts(group, requireDividendRows)]));
  const venues = Object.fromEntries([...Map.groupBy(rows, ({ exchange }) => exchange)].map(([key, group]) => [key, counts(group, requireDividendRows)]));
  const weights = Object.fromEntries(Object.entries(portfolios).map(([key, { intended }]) => {
    const weight = (test: (row: typeof rows[number]) => boolean) =>
      intended.reduce((total, { securityId, weight }) => total + (test(byId.get(securityId)!) ? weight : 0), 0);
    return [key, { intended: weight(() => true), completeCloseLeads: weight((row) => !!row.chart?.completeCloseLead),
      dualSourceWeight: weight((row) => !!row.chart && !!row.dividends),
      cashReviewWeight: weight((row) => row.cashLeads.some(({ status }) => status === "review")) }];
  }));
  return { ...manifest, ...(dividendHistoryBasis ? { dividendHistoryBasis } : {}), scope: "Ticker-based discovery of closes and cash actions. Identity continuity and wealth remain unverified.",
    counts: counts(rows, requireDividendRows), byCapitalization: groups, byListingVenue: venues, portfolioWeights: weights, rows };
}

if (import.meta.main) {
  const [command, archive, from, through, directory] = process.argv.slice(2);
  assert.ok((command === "collect" || command === "rehearse" || command === "replay") && archive && directory,
    "Use <collect|rehearse|replay> SHADOW_ARCHIVE FROM THROUGH EVIDENCE_DIRECTORY for a dated holdings window.");
  const calendar = readProspectiveCalendar(read("research/valuation/prospective-calendar.json"));
  const window = holdingSourceWindow(calendar, from, through);
  const roster = readHoldingSourceRoster(archive, calendar);
  const file = join(directory, "window.json");
  const prior = existsSync(file) ? read<ReturnType<typeof holdingSourceManifest> &
    { dividendHistoryBasis?: typeof holdingDividendHistoryBasis }>(file) : null;
  const mode = command === "replay" ? prior?.mode : command;
  assert.ok(mode === "collect" || mode === "rehearse");
  const dividendHistoryBasis = prior ? prior.dividendHistoryBasis : holdingDividendHistoryBasis;
  const manifest = { ...holdingSourceManifest(roster, window, mode), ...(dividendHistoryBasis ? { dividendHistoryBasis } : {}) };
  if (prior) assert.deepEqual(prior, manifest);
  else {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    saveHoldingFile(directory, "window.json", manifest);
  }
  const reader = holdingSourceReader(directory, window.lastClose, command === "replay" ? undefined : holdingSourceFetcher());
  console.log(JSON.stringify(await buildHoldingSourceReport(roster, window, mode, reader, dividendHistoryBasis), null, 2));
}
