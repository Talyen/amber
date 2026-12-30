import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { extractClassShareCounts } from "../scripts/sec-class-shares.ts";
import { findRestatedSplits, restateShareFacts, type ShareFact } from "../scripts/sec-share-splits.ts";
import { MIXED_SIC_CODES, sectorForCompany } from "../src/lib/sector-classification.ts";
import { formatShareCount } from "../src/lib/finance.ts";

const diluted = "WeightedAverageNumberOfDilutedSharesOutstanding";
const fact = (year: number, val: number, filedYear = year + 1): ShareFact =>
  ({ start: `${year}-01-01`, end: `${year}-12-31`, val, filed: `${filedYear}-02-15` });
const taxonomy = (facts: ShareFact[], tag = diluted) => ({ [tag]: { units: { shares: facts } } });
const splitFacts = (ratio: number) => [
  fact(2021, 100), fact(2022, 98), fact(2021, 100, 2023), fact(2023, 96), fact(2022, 98, 2024), fact(2021, 100, 2024),
  fact(2024, 95 * ratio), fact(2023, 96 * ratio, 2025), fact(2022, 98 * ratio, 2025),
];

test("a split is read from restated comparatives and applied once to earlier filings", () => {
  const facts = taxonomy(splitFacts(4));
  const splits = findRestatedSplits([facts]);
  assert.deepEqual(splits, [{ restatedFrom: "2025-02-15", factor: 4 }]);
  restateShareFacts([facts], splits);
  const values = facts[diluted].units.shares;
  assert.equal(values[0].val, 400);
  assert.equal(values.find((row) => row.end === "2024-12-31")?.val, 380);
  assert.deepEqual(findRestatedSplits([facts]), []);
});

test("growth, a single correction and filings that alternate bases are not splits", () => {
  assert.deepEqual(findRestatedSplits([taxonomy([fact(2021, 100), fact(2022, 200), fact(2021, 100, 2023)])]), []);
  assert.deepEqual(findRestatedSplits([taxonomy([fact(2021, 100), fact(2022, 98), fact(2021, 200, 2023), fact(2022, 98, 2024)])]), []);
  const alternating = [2021, 2022, 2023, 2024].flatMap((filed, i) =>
    [2018, 2019, 2020].map((year) => fact(year, i % 2 ? 125 : 100, filed)));
  assert.deepEqual(findRestatedSplits([taxonomy(alternating)]), []);
});

function instance(classes: { member: string; cover: number; diluted?: number }[]) {
  const context = (id: string, member: string, period: string) => `<context id="${id}"><entity>
    <identifier scheme="http://www.sec.gov/CIK">0000000100</identifier><segment>
    <d:explicitMember dimension="us-gaap:StatementClassOfStockAxis">${member}</d:explicitMember>
    </segment></entity><period>${period}</period></context>`;
  return `<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:d="http://xbrl.org/2006/xbrldi"
    xmlns:us-gaap="http://fasb.org/us-gaap/2025" xmlns:dei="http://xbrl.sec.gov/dei/2025">
    ${classes.map(({ member, cover, diluted: average }, i) => `
      ${context(`c${i}`, member, "<instant>2026-02-01</instant>")}
      ${context(`y${i}`, member, "<startDate>2025-01-01</startDate><endDate>2025-12-31</endDate>")}
      <dei:EntityCommonStockSharesOutstanding contextRef="c${i}">${cover}</dei:EntityCommonStockSharesOutstanding>
      ${average ? `<us-gaap:${diluted} contextRef="y${i}">${average}</us-gaap:${diluted}>` : ""}`).join("")}
  </xbrl>`;
}

test("class counts add up to one company count and skip preferred stock", () => {
  const counts = extractClassShareCounts(instance([
    { member: "us-gaap:CommonClassAMember", cover: 100, diluted: 105 },
    { member: "us-gaap:CommonClassBMember", cover: 230 },
    { member: "us-gaap:SeriesAPreferredStockMember", cover: 40 },
  ]), "0000000100");
  assert.equal(counts.annual.get("2025-12-31"), 330);
  assert.equal(counts.largestClass.get("2025-12-31"), 105);
  assert.deepEqual(counts.outstanding, { asOf: "2026-02-01", shares: 330 });
});

test("a cover line that totals the other classes is not counted twice", () => {
  const classes = [{ member: "us-gaap:CommonClassAMember", cover: 130 }, { member: "us-gaap:CommonClassBMember", cover: 140 }];
  const total = extractClassShareCounts(instance([...classes, { member: "us-gaap:CommonStockMember", cover: 270 }]), "100");
  assert.equal(total.outstanding?.shares, 270);
  const mainClass = extractClassShareCounts(instance([
    { member: "us-gaap:CommonStockMember", cover: 35 }, { member: "us-gaap:CommonClassBMember", cover: 5 },
  ]), "100");
  assert.equal(mainClass.outstanding?.shares, 40);
});

test("sectors follow the SEC industry code, with reviewed sectors only for mixed codes", () => {
  assert.equal(sectorForCompany("1", 6324), "Healthcare");
  assert.equal(sectorForCompany("1", 6021), "Financials");
  assert.equal(sectorForCompany("1", 6798), "Real Estate & REITs");
  assert.equal(sectorForCompany("1", 3714), "Consumer & Retail");
  // Snap-on, Knight-Swift, Republic Services and Southern Copper were once placed by words in their names.
  for (const sic of [3420, 4213, 4953, 1000]) assert.equal(sectorForCompany("1", sic), "Industrials & Materials");
  assert.equal(sectorForCompany("1", 8900), "Industrials & Materials");
  const reviewed: { cik: string; ticker: string; sic: number; sector: string }[] =
    JSON.parse(readFileSync(new URL("../src/data/reviewed-sectors.json", import.meta.url), "utf8"));
  assert.equal(new Set(reviewed.map((row) => row.cik)).size, reviewed.length);
  for (const row of reviewed) {
    assert.ok(MIXED_SIC_CODES.has(row.sic), `${row.ticker} has a specific code, so the rule decides`);
    assert.notEqual(sectorForCompany("1", row.sic), row.sector, `${row.ticker} repeats the rule for its code`);
    assert.equal(sectorForCompany(row.cik, row.sic), row.sector);
  }
});

test("a missing share count is not displayed as zero", () => {
  assert.equal(formatShareCount(0), "N/A");
  assert.equal(formatShareCount(1316), "1,316M");
});
