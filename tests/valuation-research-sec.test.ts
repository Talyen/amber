import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { evaluateValuationSnapshot } from "../src/lib/finance.ts";
import { companyFactsAtDecision, reconstructSecFinancials, scopeCompanyFactsToFormation, type SecSubmission } from "../scripts/valuation-research-sec.ts";

test("SEC acceptance and exact filing periods govern TTM reconstruction", (t) => {
  const cik = "0000320193";
  const common = { cik, name: "Apple Inc", sic: 3571, archive: "fixture.zip" };
  const filing = (accession: string, periodEnd: string, fiscalYear: number, fiscalPeriod: "FY" | "Q2", acceptedAt: string) => ({
    ...common, accession, periodEnd, fiscalYear, fiscalPeriod, acceptedAt,
    form: fiscalPeriod === "FY" ? "10-K" : "10-Q", filed: acceptedAt.slice(0, 10),
  } satisfies SecSubmission);
  const fy = filing("fy", "2019-09-30", 2019, "FY", "2019-10-31T16:00:00-04:00");
  const prior = filing("prior", "2019-03-31", 2019, "Q2", "2019-05-01T16:00:00-04:00");
  const current = filing("current", "2020-03-31", 2020, "Q2", "2020-04-30T16:30:00-04:00");
  const late = filing("late", "2020-03-31", 2020, "Q2", "2020-06-30T16:15:00-04:00");
  const periods = [
    ["fy", "2018-09-30", "2019-09-28"],
    ["prior", "2018-09-30", "2019-03-30"],
    ["current", "2019-09-29", "2020-03-28"],
    ["late", "2019-09-29", "2020-03-28"],
  ];
  const values = (numbers: number[]) => periods.map(([accn, start, end], index) => ({
    accn, start, end, val: numbers[index] * 1_000_000,
  }));
  const doc = { cik: 320193, facts: { "us-gaap": {
    Revenues: { units: { USD: values([260174, 142325, 150132, 1000000]) } },
    NetCashProvidedByUsedInOperatingActivities: { units: { USD: values([69000, 33600, 43900, 1000000]) } },
    PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: values([10495, 6308, 4510, 1000000]) } },
    ShareBasedCompensation: { units: { USD: values([6068, 3174, 3358, 1000000]) } },
    WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: values([4649, 4790, 4405, 10000]) } },
  } } };
  const root = mkdtempSync(join(tmpdir(), "amber-filing-clock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "facts.json.gz");
  writeFileSync(path, gzipSync(JSON.stringify(doc)));
  const decision = { date: "2020-06-30", closeAt: "2020-06-30T20:00:00.000Z" };
  const staged = companyFactsAtDecision(path, cik, [fy, prior, current, late], decision);
  const scoped = scopeCompanyFactsToFormation(gzipSync(JSON.stringify(doc)), cik, new Set(["fy", "prior", "current"]), decision.date);
  const formationFacts = JSON.parse(gunzipSync(scoped).toString()) as typeof doc;
  assert.deepEqual(formationFacts.facts["us-gaap"].Revenues.units.USD, doc.facts["us-gaap"].Revenues.units.USD.slice(0, 3));
  writeFileSync(path, scoped);
  assert.deepEqual(companyFactsAtDecision(path, cik, [fy, prior, current, late], decision), staged);
  const actual = reconstructSecFinancials(staged.facts, staged.filings)!;
  assert.equal(actual.latest.periodEnd, "2020-03-28");
  assert.equal(actual.annuals.at(-1)?.fiscalYear, "TTM");
  assert.equal(actual.annuals.at(-1)?.revenue, 267981);
  assert.equal(actual.annuals.at(-1)?.operatingCashFlow, 79300);
  assert.ok(actual.annuals.at(-1)?.evidence.revenue.every(({ accession }) => accession !== "late"));
});

test("a dated valuation withholds missing SIC even if its display sector implies a business type", () => {
  const raw = { ticker: "EXAMPLE", sector: "Financials", price: 10, cashAndEquiv: 0, totalDebt: 0, annuals: [] };
  const result = evaluateValuationSnapshot(raw, Date.parse("2020-06-30T20:00:00Z"), "dated");
  assert.equal(result.route, null);
  assert.equal(result.withholding, "missing-dated-sic");
  assert.equal(result.base.projection, null);
});

test("exact fiscal dates in the next calendar month retain their own accession", (t) => {
  const cik = "0000320193";
  const decision = { date: "2023-09-29", closeAt: "2023-09-29T20:00:00.000Z" };
  const filing: SecSubmission = { cik, name: "Example", sic: 3571, archive: "fixture.zip", accession: "current",
    periodEnd: "2023-07-01", fiscalYear: 2023, fiscalPeriod: "Q3", form: "10-Q", filed: "2023-08-04",
    acceptedAt: "2023-08-03T18:00:00-04:00" };
  const root = mkdtempSync(join(tmpdir(), "amber-weekly-fiscal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "facts.json.gz");
  const doc = { cik: 320193, facts: { "us-gaap": { Assets: { units: { USD: [
    { accn: "current", end: "2023-07-01", val: 100 },
  ] } } } } };
  writeFileSync(path, gzipSync(JSON.stringify(doc)));
  assert.equal(companyFactsAtDecision(path, cik, [filing], decision).filings.length, 0, "Legacy replays retain their original behavior.");
  const result = companyFactsAtDecision(path, cik, [filing], decision, "fiscal-date-v2");
  assert.equal(result.filings.length, 1);
  assert.equal(result.filings[0].periodEnd, "2023-07-01");
  // Both dates map to the same reported month, but their conflict stays withheld.
  doc.facts["us-gaap"].Assets.units.USD.push({ accn: "current", end: "2023-06-30", val: 99 });
  writeFileSync(path, gzipSync(JSON.stringify(doc)));
  assert.equal(companyFactsAtDecision(path, cik, [filing], decision, "fiscal-date-v2").filings.length, 0);
});
