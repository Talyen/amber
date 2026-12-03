import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBrokerageCsv } from "../src/lib/portfolio-csv.ts";

const known = new Set(["NVDA", "MSFT", "AAPL", "GOOG"]);
const prices = new Map([["NVDA", 100], ["MSFT", 200], ["AAPL", 300]]);

test("weight imports preserve explicit zeroes and skip negatives and missing weights", () => {
  const result = parseBrokerageCsv(
    "Symbol,Weight,Quantity\nNVDA,0%,50\nMSFT,40%,10\nAAPL,-5%,5\nGOOG,,30",
    known,
    prices,
  );
  assert.equal(result.mode, "weight");
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 0 }, { ticker: "MSFT", value: 40 }]);
  assert.deepEqual(result.negativeTickers, ["AAPL"]);
  assert.deepEqual(result.missingAllocationTickers, ["GOOG"]);
});

test("dollar imports preserve zero and convert share counts only when market value is missing", () => {
  const result = parseBrokerageCsv(
    "Symbol,Market Value,Quantity\nNVDA,0,50\nMSFT,,10\nAAPL,($150),5\nMSFT,$25,4",
    known,
    prices,
  );
  assert.equal(result.mode, "dollars");
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 0 }, { ticker: "MSFT", value: 2025 }]);
  assert.deepEqual(result.negativeTickers, ["AAPL"]);
});

test("quoted delimiters and newlines preserve records and cost basis does not stand in for market value", () => {
  const result = parseBrokerageCsv(
    'Symbol\tDescription\tCost Basis Value\tQuantity\r\nNVDA\t"Company, Inc., Equity, Common\nClass A"\t"1,000"\t20\r\nMSFT\tOther\t"2,000"\t5',
    known,
    prices,
  );
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 2000 }, { ticker: "MSFT", value: 1000 }]);
  assert.deepEqual(parseBrokerageCsv("NVDA\nMSFT", known).holdings, [
    { ticker: "NVDA", value: 10 }, { ticker: "MSFT", value: 10 },
  ]);
});

test("a market value change is not the current holding value", () => {
  const result = parseBrokerageCsv("Symbol,Market Value Change,Quantity\nNVDA,$5,2", known, prices);
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 200 }]);
});

test("a report title mentioning symbols does not replace the table header", () => {
  const result = parseBrokerageCsv("Portfolio by ticker\nDescription,Symbol,Current Value\nApple Inc,AAPL,125", known);
  assert.deepEqual(result.holdings, [{ ticker: "AAPL", value: 125 }]);
  assert.equal(result.mode, "dollars");
  const symbolsOnly = parseBrokerageCsv("Portfolio by ticker\nDescription,Symbol\nApple Inc,AAPL", known);
  assert.deepEqual(symbolsOnly.holdings, [{ ticker: "AAPL", value: 10 }]);
});

test("a percentage of market value column supplies portfolio weights", () => {
  const csv = "Symbol,% of Market Value\nAAPL,75%\nMSFT,25%";
  const result = parseBrokerageCsv(csv, known);
  assert.equal(result.mode, "weight");
  assert.deepEqual(result.holdings, [{ ticker: "AAPL", value: 75 }, { ticker: "MSFT", value: 25 }]);
});

test("small relative weights survive import without rounding to zero", () => {
  const result = parseBrokerageCsv("Symbol,Weight\nAAPL,0.004\nMSFT,0.002", known);
  assert.deepEqual(result.holdings, [{ ticker: "AAPL", value: 0.004 }, { ticker: "MSFT", value: 0.002 }]);
});

test("headerless tab-separated positions keep thousands separators inside dollar amounts", () => {
  const result = parseBrokerageCsv("NVDA\t$1,250,000\nMSFT\t$250,000", known);
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 1250000 }, { ticker: "MSFT", value: 250000 }]);
});

test("portfolio percentage headers retain unequal allocations", () => {
  const result = parseBrokerageCsv("Symbol,% of Portfolio\nNVDA,75%\nMSFT,25%", known);
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 75 }, { ticker: "MSFT", value: 25 }]);
});

test("value per share is multiplied by the holding quantity", () => {
  const result = parseBrokerageCsv(
    "Symbol,Market Value Per Share,Quantity\nNVDA,$90,12\nMSFT,$210,3",
    known, prices,
  );
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 1080 }, { ticker: "MSFT", value: 630 }]);
});
