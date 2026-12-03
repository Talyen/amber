import assert from "node:assert/strict";
import test from "node:test";
import { commonBookBridge } from "../scripts/valuation-research-bank-book-bridge.ts";
import type { CapitalExtract } from "../scripts/valuation-research-bank-capital-proof.ts";

const accession = "0000123456-20-000028";
const cik = "0000123456";
const period = "2020-06-30";
const version = "us-gaap/2020";
type Line = { tag: string; label: string; value?: number; sign?: number };

const cashlessFacts = { cik: 123456, facts: {} };
const liability = { tag: "Liabilities", label: "Total liabilities" };
const equityLines = [
  { tag: "CommonStockValue", label: "Common stock", value: 10 },
  { tag: "AdditionalPaidInCapital", label: "Capital surplus", value: 70 },
  { tag: "RetainedEarningsAccumulatedDeficit", label: "Retained earnings", value: 30 },
  { tag: "TreasuryStockValue", label: "Treasury shares", value: 10, sign: -1 },
];
const close = { tag: "StockholdersEquity", label: "Total shareholders' equity", value: 100 };

function balance(lines: Line[]): CapitalExtract {
  return { period,
    balanceLines: lines.map(({ tag, label, sign = 1 }, index) => ({ report: 2, line: index + 1, tag, version, label, sign })),
    numbers: lines.flatMap(({ tag, value }) => value === undefined ? [] : [{ tag, version, unit: "USD", value: String(value) }]),
  };
}

test("a closed common-only balance supports its filed total and ignores a nonnumeric commitments heading", () => {
  const header = { tag: "CommitmentsAndContingencies", label: "Commitments and contingencies" };
  const input = balance([liability, header, ...equityLines, close]);
  assert.equal(commonBookBridge(cik, accession, input, cashlessFacts)?.value, 100);
  const valued = balance([liability, { ...header, value: 5 }, ...equityLines, close]);
  assert.equal(commonBookBridge(cik, accession, valued, cashlessFacts), null);
});

test("zero preferred par leaves a generic capital surplus unresolved without a no-issuance disclosure", () => {
  const displayed = { tag: "PreferredStockValue", label: "Preferred stock", value: 0 };
  assert.equal(commonBookBridge(cik, accession, balance([liability, displayed, ...equityLines, close]), cashlessFacts), null);
  const noIssued = { ...displayed, label: "Preferred stock, none issued" };
  assert.equal(commonBookBridge(cik, accession, balance([liability, noIssued, ...equityLines, close]), cashlessFacts)?.value, 100);
});

test("a separate preferred carrying amount and minority interest are removed from consolidated equity", () => {
  const preferred = { tag: "PreferredStockIncludingAdditionalPaidInCapital", label: "Preferred stock and related surplus", value: 12 };
  const minority = { tag: "MinorityInterest", label: "Noncontrolling interest", value: 3 };
  const consolidated = { tag: "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
    label: "Total equity including minority interest", value: 115 };
  const confirmed = balance([liability, preferred, ...equityLines, minority, consolidated]);
  assert.equal(commonBookBridge(cik, accession, confirmed, cashlessFacts)?.value, 100);
  const ambiguous = balance([liability, { ...preferred, tag: "PreferredStockValue" }, ...equityLines, minority, consolidated]);
  assert.equal(commonBookBridge(cik, accession, ambiguous, cashlessFacts), null);
});
