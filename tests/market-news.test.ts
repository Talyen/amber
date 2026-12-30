import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test, type TestContext } from "node:test";

const companies = [
  ["NVDA", "Nvidia"], ["AAPL", "Apple"], ["MSFT", "Microsoft"], ["AMZN", "Amazon"],
  ["TSLA", "Tesla"], ["V", "Visa Inc."], ["LMT", "Lockheed Martin"], ["MCD", "McDonald's"],
  ["WLA", "Willow Technologies"], ["TXA", "Texas Alder Holdings"], ["WLB", "Willow Group"],
].map(([ticker, name]) => ({ ticker, name }));
const modules = new Map([
  ["@/data/db-cache", "export const sharedCache = fn => fn"],
  ["@/data/repository", `export const getFundamentalsIndex = () => ${JSON.stringify(companies)}`],
  ["@/lib/trending", "export const getTrendingTickers = () => []"],
]);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = modules.get(specifier);
    return source === undefined ? nextResolve(specifier, context) : {
      url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true,
    };
  },
});
after(() => hooks.deregister());
const { fetchCuratedNews } = await import("../src/lib/market-news.ts");

async function headlines(t: TestContext, ticker: string, stories: { title: string; date?: string }[]) {
  const items = stories.map(({ title, date }, i) =>
    `<item><title><![CDATA[${title}]]></title><link>https://example.org/${i}</link><source>Reuters</source>${date ? `<pubDate>${date}</pubDate>` : ""}</item>`
  );
  t.mock.method(globalThis, "fetch", async () => new Response(`<rss><channel>${items.join("")}</channel></rss>`));
  return (await fetchCuratedNews(ticker)).items;
}

test("an editorial subtitle following a dash remains part of the headline", async t => {
  const title = "Apple opens a new factory - production starts in March";
  const items = await headlines(t, "AAPL", [{ title }, { title: "Apple expands in Asia - Reuters" }]);
  assert.deepEqual(items.map(item => item.title), [title, "Apple expands in Asia"]);
});

test("a watched company mentioned fifth in a headline is included in the feed and its ticker chips", async t => {
  const items = await headlines(t, "TSLA", [{ title: "Nvidia, Apple, Microsoft, Amazon and Tesla report earnings" }]);
  assert.equal(items.length, 1);
  assert.ok(items[0].tickers.includes("TSLA"));
  assert.ok(items[0].tickers.length <= 4);
});

test("different stories with the same long introduction survive deduplication", async t => {
  const prefix = "Apple announces the results of its quarterly shareholder meeting in California";
  const titles = [prefix + ": dividend approved", prefix + ": director steps down"];
  const items = await headlines(t, "AAPL", [...titles, titles[0]].map(title => ({ title })));
  assert.deepEqual(items.map(item => item.title), titles);
});

test("Visa's feed excludes immigration stories and retains company coverage", async t => {
  const titles = ["UK raises work visa fees for tech staff", "Visa shares rise on earnings", "Visa and Mastercard report strong results", "Payments firm (NYSE: V) expands", "Regulator sues Visa"];
  const items = await headlines(t, "V", titles.map(title => ({ title })));
  assert.deepEqual(items.map(item => item.title), titles.slice(1));
});

test("unknown publication dates do not outrank dated articles from the same publisher", async t => {
  const items = await headlines(t, "AAPL", [
    { title: "Apple adds new supplier" }, { title: "Apple updates prices", date: "unavailable" },
    { title: "Apple publishes results", date: new Date(Date.now() - 3600000).toUTCString() },
  ]);
  assert.equal(items[0].title, "Apple publishes results");
});

test("an undated duplicate cannot displace a dated copy of the same headline", async t => {
  const title = "Apple announces quarterly results";
  const date = "Tue, 01 Dec 2026 15:00:00 GMT";
  const items = await headlines(t, "AAPL", [{ title }, { title, date }]);
  assert.deepEqual(items.map(item => item.pubDate), [date]);
});

test("ticker notation works in sentence-case stock headlines", async t => {
  const titles = ["LMT shares rise after earnings", "LMT stock falls in late trading"];
  const items = await headlines(t, "LMT", titles.map(title => ({ title })));
  assert.deepEqual(items.map(item => item.title), titles);
});

test("word and phrase matches keep universe order and respect word boundaries", async t => {
  const items = await headlines(t, "WLA,WLB,TXA", [
    { title: "Texas Alder partners with WILLOW and expands Willow's plant" },
    { title: "Pussywillow and Texas Alderwood announce earnings" },
  ]);
  assert.deepEqual(items.map(item => item.tickers), [["WLA", "TXA", "WLB"]]);
});

test("typographic apostrophes preserve company matches and the published headline", async t => {
  const title = "McDonald’s reports higher quarterly sales";
  const items = await headlines(t, "MCD", [{ title }]);
  assert.deepEqual(items.map(item => [item.title, item.tickers]), [[title, ["MCD"]]]);
});

test("failed news batches can be retried and an empty RSS feed is a successful response", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await assert.rejects(fetchCuratedNews("AAPL"), /temporarily unavailable/);
  fetch.mock.mockImplementation(async () => new Response("<rss><channel></channel></rss>"));
  assert.deepEqual((await fetchCuratedNews("AAPL")).items, []);
});

test("usable news from a second batch survives a first-batch outage", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => ++calls === 1
    ? new Response(null, { status: 503 })
    : new Response("<rss><channel><item><title>Visa announces earnings</title><link>https://example.org/v</link><source>Reuters</source></item></channel></rss>"));
  assert.deepEqual((await fetchCuratedNews("AAPL,AMZN,LMT,MSFT,NVDA,TSLA,V")).items.map(row => row.tickers), [["V"]]);
});

test("numeric XML entities and publisher typography preserve covered news", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(
    "<rss><channel><item><title>McDonald&amp;#x2019;s reports earnings - Barron’s</title><link>https://example.org/mcd</link><source>Barron’s</source></item></channel></rss>"
  ));
  const [item] = (await fetchCuratedNews("MCD")).items;
  assert.deepEqual([item?.source, item?.title], ["Barron's", "McDonald’s reports earnings"]);
});

test("stock quote pages are not treated as news", async t => {
  const items = await headlines(t, "AAPL", [
    { title: "Apple Inc. (AAPL) Stock Price and Data" },
    { title: "Apple Stock Quote" },
    { title: "Apple raises its dividend" },
  ]);
  assert.deepEqual(items.map(item => item.title), ["Apple raises its dividend"]);
});
