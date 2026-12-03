import assert from "node:assert/strict";
import test from "node:test";
import { fiscalShareBridge } from "../scripts/valuation-research-bank-share-bridge.ts";
import type { CapitalExtract } from "../scripts/valuation-research-bank-capital-proof.ts";
import type { CompanyFacts } from "../scripts/valuation-research-bank-statements.ts";

const cik = "0000123456";
const accession = "0000123456-20-000028";
const period = "2020-06-30";
const version = "us-gaap/2020";

function fixture(): CapitalExtract {
  return { period, balanceLines: [
    { report: 2, line: 1, tag: "CommonStockValue", label: "Common stock, 11,000 shares issued", version, sign: 1 },
    { report: 2, line: 2, tag: "TreasuryStockCommonValue", label: "Treasury stock at cost, 1,250 shares", version, sign: -1 },
    { report: 2, line: 3, tag: "StockholdersEquity", label: "Total shareholders' equity", version, sign: 1 },
  ], numbers: [
    { tag: "CommonStockSharesIssued", unit: "shares", value: "11000", version },
  ] };
}

function facts(treasuryAlias = 1250, extra: CompanyFacts["facts"][string] = {}): CompanyFacts {
  return { cik: 123456, facts: { "us-gaap": {
    TreasuryStockCommonShares: { units: { shares: [{ accn: accession, end: period, val: treasuryAlias }] } },
    ...extra,
  } } };
}

test("the original treasury-common instant and the balance labels establish outstanding shares", () => {
  const result = fiscalShareBridge(cik, accession, fixture(), facts());
  assert.equal(result?.value, 9750);
  assert.equal(result?.treasury[0].tag, "TreasuryStockCommonShares");
  assert.equal(result?.issuedShares, 11000);
});

test("conflicting treasury tags or a separate outstanding count leave shares unresolved", () => {
  const alternate = fixture();
  alternate.numbers.push({ tag: "TreasuryStockShares", unit: "shares", value: "1251", version });
  assert.equal(fiscalShareBridge(cik, accession, alternate, facts()), null);
  const explicit = facts(1250, { CommonStockSharesOutstanding: { units: { shares: [{ accn: accession, end: period, val: 9600 }] } } });
  assert.equal(fiscalShareBridge(cik, accession, fixture(), explicit), null);
});

test("multiple common classes, a period purchase label, or already outstanding shares prevent the bridge", () => {
  const plural = fixture();
  plural.balanceLines[0].label = "Class A and Class B common stock, 11,000 shares issued";
  assert.equal(fiscalShareBridge(cik, accession, plural, facts()), null);
  const purchases = fixture();
  purchases.balanceLines[1].label = "Treasury stock, at cost";
  purchases.balanceLines.push({ report: 3, line: 2, tag: "TreasuryStockCommonShares",
    label: "Treasury stock, shares purchased", version, sign: 1 });
  assert.equal(fiscalShareBridge(cik, accession, purchases, facts()), null);
  const net = fixture();
  net.balanceLines[0].label = "Common stock, 11,000 shares issued and outstanding";
  assert.equal(fiscalShareBridge(cik, accession, net, facts()), null);
});
