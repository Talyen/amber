import assert from "node:assert/strict";
import { test } from "node:test";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";
import { buildSearchIndexEntry } from "../src/data/search-index.ts";
import { toComparisonEntry } from "../src/lib/compare.ts";
import { csvCell } from "../src/lib/csv.ts";
import { downloadCsv, exportComparisonCsv } from "../src/lib/export-csv.ts";

test("CSV downloads attach the link and keep the blob URL alive past the click", (t) => {
  const events: string[] = [];
  const link = {
    href: "", download: "",
    click() { events.push("click"); },
    remove() { events.push("remove"); },
  };
  const document = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElement: () => link, body: { appendChild: () => events.push("append") } },
  });
  t.after(() => {
    if (document) Object.defineProperty(globalThis, "document", document);
    else Reflect.deleteProperty(globalThis, "document");
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(URL, "createObjectURL", () => "blob:fixture");
  t.mock.method(URL, "revokeObjectURL", () => events.push("revoke"));

  downloadCsv("fixture.csv", ["A"], [[1]]);
  assert.deepEqual(events, ["append", "click", "remove"]);
  t.mock.timers.tick(30_000);
  assert.deepEqual(events, ["append", "click", "remove", "revoke"]);
});

test("the comparison CSV quotes embedded carriage returns, newlines, commas, and quotes", async (t) => {
  const link = { href: "", download: "", click() {} };
  const document = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => link } });
  t.after(() => {
    if (document) Object.defineProperty(globalThis, "document", document);
    else Reflect.deleteProperty(globalThis, "document");
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const files: Blob[] = [];
  t.mock.method(URL, "createObjectURL", (blob: Blob) => {
    files.push(blob);
    return "blob:fixture";
  });
  const pilot = PILOT_TICKERS[0];
  const company = toComparisonEntry(buildSearchIndexEntry(pilot, Date.parse(`${pilot.priceAsOf ?? "2026-11-25"}T21:00:00Z`)));
  exportComparisonCsv([{ ...company, name: "First\rSecond", sector: 'Cloud, "Software"\nServices' }]);
  const [file] = files;
  assert.ok(file);
  assert.ok((await file.text()).includes(`${company.ticker},"First\rSecond","Cloud, ""Software""\nServices",`));
  assert.equal(link.download, `amber-compare-${company.ticker.toLowerCase()}.csv`);
});

test("CSV cells neutralize spreadsheet formulas without changing negative numbers", () => {
  assert.equal(csvCell("=1+1"), "'=1+1");
  assert.equal(csvCell("@Home, Inc."), '"\'@Home, Inc."');
  assert.equal(csvCell(-12.5), "-12.5");
  assert.equal(csvCell(null), "");
});

test("comparisons preserve cash amounts and leave ratios unavailable without positive revenue", () => {
  const company = buildSearchIndexEntry(PILOT_TICKERS[0], Date.parse("2026-12-01T21:00:00Z"));
  for (const revenue of [0, -1]) {
    const entry = toComparisonEntry({ ...company, revenue, sbcPctRevenue: 0, trueFcfMargin: 0 });
    assert.equal(entry.sbcPctRevenue, null);
    assert.equal(entry.trueFcfMargin, null);
    assert.equal(entry.sbc, company.sbc);
  }
});
