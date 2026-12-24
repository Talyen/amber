import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeTickerSymbol,
  parseTickerListInput,
  parseWholeNumberArg,
  resolveTickerFromIndex,
} from "../src/lib/mcp-input.ts";

const SAMPLE_INDEX = [
  { ticker: "NVDA", name: "NVIDIA Corporation" },
  { ticker: "AMD", name: "Advanced Micro Devices, Inc." },
  { ticker: "MSFT", name: "Microsoft Corporation" },
  { ticker: "PLTR", name: "Palantir Technologies Inc." },
  { ticker: "BRK-B", name: "Berkshire Hathaway Inc." },
  { ticker: "META", name: "Meta Platforms, Inc." },
];

test("normalizeTickerSymbol strips exchange prefixes, cashtags, and whitespace", () => {
  assert.equal(normalizeTickerSymbol(" nvda "), "NVDA");
  assert.equal(normalizeTickerSymbol("$NVDA"), "NVDA");
  assert.equal(normalizeTickerSymbol("NASDAQ:NVDA"), "NVDA");
  assert.equal(normalizeTickerSymbol("NYSE: BRK-B"), "BRK-B");
  assert.equal(normalizeTickerSymbol(""), "");
  assert.equal(normalizeTickerSymbol(null), "");
});

test("resolveTickerFromIndex resolves tickers, dot/dash variants, and company names", () => {
  assert.equal(resolveTickerFromIndex("$nvda", SAMPLE_INDEX), "NVDA");
  assert.equal(resolveTickerFromIndex("NASDAQ:MSFT", SAMPLE_INDEX), "MSFT");
  assert.equal(resolveTickerFromIndex("BRK.B", SAMPLE_INDEX), "BRK-B");
  assert.equal(resolveTickerFromIndex("Nvidia", SAMPLE_INDEX), "NVDA");
  assert.equal(resolveTickerFromIndex("Palantir", SAMPLE_INDEX), "PLTR");
  assert.equal(resolveTickerFromIndex("Meta Platforms", SAMPLE_INDEX), "META");
  assert.equal(resolveTickerFromIndex("Unknown Corp", SAMPLE_INDEX), null);
});

test("parseTickerListInput accepts arrays and delimited strings", () => {
  assert.deepEqual(parseTickerListInput(["NVDA", "AMD"]), ["NVDA", "AMD"]);
  assert.deepEqual(parseTickerListInput("NVDA, AMD, MSFT"), ["NVDA", "AMD", "MSFT"]);
  assert.deepEqual(parseTickerListInput("NVDA vs AMD"), ["NVDA", "AMD"]);
  assert.deepEqual(parseTickerListInput("NVDA / AMD"), ["NVDA", "AMD"]);
  assert.equal(parseTickerListInput(["NVDA", 123]), null);
  assert.equal(parseTickerListInput(42), null);
});

test("parseWholeNumberArg accepts integer numbers and integer strings within bounds", () => {
  assert.equal(parseWholeNumberArg(undefined, 15, 1, 50), 15);
  assert.equal(parseWholeNumberArg(10, 15, 1, 50), 10);
  assert.equal(parseWholeNumberArg("10", 15, 1, 50), 10);
  assert.equal(parseWholeNumberArg(" 25 ", 15, 1, 50), 25);
  assert.equal(parseWholeNumberArg("10.5", 15, 1, 50), null);
  assert.equal(parseWholeNumberArg(0, 15, 1, 50), null);
  assert.equal(parseWholeNumberArg(51, 15, 1, 50), null);
  assert.equal(parseWholeNumberArg("abc", 15, 1, 50), null);
});
