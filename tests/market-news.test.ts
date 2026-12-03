import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test, type TestContext } from "node:test";

const companies = [
  ["NVDA", "Nvidia"], ["AAPL", "Apple"], ["MSFT", "Microsoft"], ["AMZN", "Amazon"],
  ["TSLA", "Tesla"], ["V", "Visa Inc."],
].map(([ticker, name]) => ({ ticker, name }));
const modules = new Map([
  ["next/cache", "export const unstable_cache = fn => fn"],
  ["@/data/repository", `export const getSearchIndex = () => ${JSON.stringify(companies)}`],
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
