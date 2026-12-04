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

test("per-share market value with a USD unit is a price, even without a cached quote", () => {
  const result = parseBrokerageCsv("Ticker,Market Value Per Share (USD),Shares\nNVDA,90,12", known);
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 1080 }]);
});

test("changes in portfolio weight do not replace quantities when importing holdings", () => {
  const result = parseBrokerageCsv("Ticker,Change in Portfolio Weight,Quantity\nNVDA,1%,12", known, prices);
  assert.equal(result.mode, "dollars");
  assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 1200 }]);
});

test("percentage columns with the unit after the name preserve portfolio weights", () => {
  for (const header of ["Portfolio (%)", "Value (%)", "Position Value (%)"]) {
    const result = parseBrokerageCsv(`Symbol,${header}\nNVDA,75\nMSFT,25%`, known);
    assert.equal(result.mode, "weight");
    assert.deepEqual(result.holdings, [{ ticker: "NVDA", value: 75 }, { ticker: "MSFT", value: 25 }]);
  }
});

test("brokerage decimal commas retain cents and reject malformed grouping", () => {
  const result = parseBrokerageCsv(
    'Symbol,Value\nNVDA,"12,50"\nMSFT,"1.234,56"\nAAPL,"1,234.56"\nGOOG,"1,23,45"',
    known,
  );
  assert.deepEqual(result.holdings, [
    { ticker: "NVDA", value: 12.5 }, { ticker: "MSFT", value: 1234.56 }, { ticker: "AAPL", value: 1234.56 },
  ]);
  assert.deepEqual(parseBrokerageCsv('Symbol,Weight\nNVDA,"0,125%"', known).holdings,
    [{ ticker: "NVDA", value: 0.125 }]);
  assert.deepEqual(result.missingAllocationTickers, ["GOOG"]);
});

test("semicolon-separated brokerage exports preserve decimal commas and quoted descriptions", () => {
  const result = parseBrokerageCsv('Description;Symbol;Market Value\n"Example, Inc.; stock";AAPL;1.234,56\nOther;MSFT;12,50', known);
  assert.deepEqual(result.holdings, [{ ticker: "AAPL", value: 1234.56 }, { ticker: "MSFT", value: 12.5 }]);
  assert.deepEqual(parseBrokerageCsv("AAPL;15,25\nMSFT;0,50", known).holdings,
    [{ ticker: "AAPL", value: 15.25 }, { ticker: "MSFT", value: 0.5 }]);
});

test("target allocations never stand in for owned positions", () => {
  assert.deepEqual(parseBrokerageCsv("Symbol,Target Weight,Current Weight\nNVDA,15%,4%", known).holdings,
    [{ ticker: "NVDA", value: 4 }]);
  const shares = parseBrokerageCsv("Symbol,Target Weight,Shares\nNVDA,15%,2", known, prices);
  assert.equal(shares.mode, "dollars");
  assert.deepEqual(shares.holdings, [{ ticker: "NVDA", value: 200 }]);
  const planned = parseBrokerageCsv("Symbol,Target Weight\nNVDA,15%", known);
  assert.deepEqual(planned.holdings, []);
  assert.deepEqual(planned.missingAllocationTickers, ["NVDA"]);
});

test("issuer share counts cannot become brokerage position sizes", () => {
  const withOwned = parseBrokerageCsv("Ticker,Shares Outstanding,Shares Held,Price\nNVDA,2000000,3,10", known);
  assert.deepEqual(withOwned.holdings, [{ ticker: "NVDA", value: 30 }]);
  for (const header of ["Shares Outstanding", "Outstanding Shares"]) {
    const missing = parseBrokerageCsv(`Ticker,${header}\nNVDA,2000000`, known, prices);
    assert.deepEqual(missing.holdings, []);
    assert.deepEqual(missing.missingAllocationTickers, ["NVDA"]);
  }
});

test("class-share symbol variants combine into the covered class using its quote", () => {
  const input = "Symbol,Shares\nBRK-B,2\nBRK/B,1\nBRK.B,3\nBRK-A,1";
  const result = parseBrokerageCsv(input, new Set(["BRK.B"]), new Map([["BRK.B", 100]]));
  assert.deepEqual(result.holdings, [{ ticker: "BRK.B", value: 600 }]);
  assert.deepEqual(result.skippedTickers, ["BRK-A"]);
  const exact = parseBrokerageCsv("Ticker,Value\nBRK-B,10", new Set(["BRK.B", "BRK-B"]));
  assert.equal(exact.holdings[0].ticker, "BRK-B");
  const european = parseBrokerageCsv("BRK/B;12,25", new Set(["BRK.B"]));
  assert.deepEqual(european.holdings, [{ ticker: "BRK.B", value: 12.25 }]);
});

test("a previous quantity or change in shares cannot replace the current position", () => {
  const positions = parseBrokerageCsv("Ticker,Previous Quantity,Current Shares,Price\nNVDA,100,2,10", known);
  assert.deepEqual(positions.holdings, [{ ticker: "NVDA", value: 20 }]);
  const changes = parseBrokerageCsv("Ticker,Share Quantity Change\nNVDA,5", known, prices);
  assert.deepEqual(changes.holdings, []);
  assert.deepEqual(changes.missingAllocationTickers, ["NVDA"]);
});

test("cost or performance columns alone never invent equal portfolio weights", () => {
  for (const header of ["Cost Basis", "Previous Market Value", "Unrealized Gain/Loss"]) {
    const result = parseBrokerageCsv(`Ticker,${header}\nMSFT,500\nAAPL,1250`, known);
    assert.deepEqual(result.holdings, []);
    assert.deepEqual(result.missingAllocationTickers, ["MSFT", "AAPL"]);
  }
});
