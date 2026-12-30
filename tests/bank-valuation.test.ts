import { strict as assert } from "node:assert";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tempDir } from "./helpers/temp-dir.ts";
import { join } from "node:path";
import { measuredRotcePersistence, valueBank } from "../src/lib/bank-valuation/model.ts";
import { getPublishedBankValuation } from "../src/lib/bank-valuation/published.ts";

test("bank fair value includes discounted distributions and terminal stock price", () => {
  const result = valueBank({
    tangibleBookPerShare: 100,
    normalizedReturnOnTangibleEquity: 0.15,
    payoutRatio: 0.45,
  });
  assert.ok(result);
  assert.equal(result.projectedDistributionsPerShare.length, 5);
  assert.ok(result.presentValueOfDistributions > 0);
  assert.ok(Math.abs(result.fairValue - result.presentValueOfTerminalPrice - result.presentValueOfDistributions) < 1e-10);
  assert.ok(Math.abs(result.presentValueOfTerminalPrice - result.fiveYearTarget / 1.1 ** 5) < 1e-10);
  const higherCapital = valueBank({
    tangibleBookPerShare: 100,
    normalizedReturnOnTangibleEquity: 0.15,
    payoutRatio: 0.45,
    minimumCapitalGrowth: 0.12,
  });
  assert.ok(higherCapital);
  assert.ok(higherCapital.presentValueOfDistributions < result.presentValueOfDistributions);
  assert.ok(higherCapital.projectedTangibleBookPerShare > result.projectedTangibleBookPerShare);
});

test("a measured share of a bank's return spread survives five years and keeps fading", () => {
  const value = (normalizedReturnOnTangibleEquity: number, franchiseRotcePersistence?: number) => valueBank({
    tangibleBookPerShare: 100, normalizedReturnOnTangibleEquity, payoutRatio: 0.45, franchiseRotcePersistence,
  })!;
  const strong = value(0.21, measuredRotcePersistence), weak = value(0.05, measuredRotcePersistence);
  assert.ok(Math.abs(strong.terminalReturnOnTangibleEquity - 0.145) < 1e-10);
  assert.ok(Math.abs(weak.terminalReturnOnTangibleEquity - 0.089) < 1e-10);

  // The closed-form terminal value matches discounting the fading spread year by year.
  let spread = 0.035, book = 1, multiple = 0;
  for (let year = 1; year <= 2000; year++) {
    spread *= measuredRotcePersistence ** (1 / 5);
    multiple += book * (0.11 + spread - 0.03) / 1.1 ** year;
    book *= 1.03;
  }
  assert.ok(Math.abs(strong.fiveYearTarget / strong.projectedTangibleBookPerShare - multiple) < 1e-9);

  const typical = value(0.11, measuredRotcePersistence);
  assert.ok(Math.abs(typical.fairValue - value(0.11).fairValue) < 1e-10, "an 11% bank has no spread to fade");
  assert.ok(strong.fairValue > value(0.21).fairValue && weak.fairValue < value(0.05).fairValue);
  assert.equal(value(0.11, 1.1), null);
});

test("books published without a persistence replay the straight-line schedule", () => {
  const bank = getPublishedBankValuation("ZION", "109380");
  assert.ok(bank?.status === "valued" && bank.bank);
  assert.equal(bank.bank.franchiseRotcePersistence, undefined);
  assert.ok(Math.abs(valueBank(bank.bank)!.fairValue - bank.fairValue) < 1e-10);
});

test("bank model supports franchise ROTCE persistence, credit normalization, and buyback accretion/dilution", () => {
  const base = valueBank({
    tangibleBookPerShare: 50,
    normalizedReturnOnTangibleEquity: 0.17,
    payoutRatio: 0.5,
  });
  const franchise = valueBank({
    tangibleBookPerShare: 50,
    normalizedReturnOnTangibleEquity: 0.17,
    payoutRatio: 0.5,
    franchiseRotcePersistence: 0.5,
  });
  assert.ok(base && franchise);
  assert.equal(base.terminalReturnOnTangibleEquity, 0.11);
  assert.ok(Math.abs(franchise.terminalReturnOnTangibleEquity - 0.14) < 1e-10);
  assert.ok(franchise.fairValue > base.fairValue);

  const creditNormalized = valueBank({
    tangibleBookPerShare: 50,
    normalizedReturnOnTangibleEquity: 0.17,
    payoutRatio: 0.5,
    creditProvisionAdjustment: -0.02,
  });
  assert.ok(creditNormalized);
  assert.ok(Math.abs(creditNormalized.normalizedReturnOnTangibleEquity - 0.15) < 1e-10);
  assert.ok(creditNormalized.fairValue < base.fairValue);

  const cheapBuyback = valueBank({
    tangibleBookPerShare: 50,
    normalizedReturnOnTangibleEquity: 0.14,
    payoutRatio: 0.5,
    buybackShareOfPayout: 0.5,
    currentPricePerShare: 35,
  });
  const expensiveBuyback = valueBank({
    tangibleBookPerShare: 50,
    normalizedReturnOnTangibleEquity: 0.14,
    payoutRatio: 0.5,
    buybackShareOfPayout: 0.5,
    currentPricePerShare: 110,
  });
  assert.ok(cheapBuyback && expensiveBuyback);
  assert.ok(cheapBuyback.projectedTangibleBookPerShare > expensiveBuyback.projectedTangibleBookPerShare);
  assert.ok(cheapBuyback.fairValue > expensiveBuyback.fairValue);
});

test("published bank valuation requires both ticker and matching issuer", () => {
  const bank = getPublishedBankValuation("zion", "109380");
  assert.equal(bank?.status, "valued");
  assert.equal(bank?.securityId, "Nasdaq:ZION");
  assert.equal(getPublishedBankValuation("ZION", "70858"), undefined);
  assert.equal(getPublishedBankValuation("ZION", null), undefined);
  assert.equal(getPublishedBankValuation("JPM", "19617")?.status, "unavailable");
});

test("bank publication excludes filings at the cutoff and preserves the last valid book", (t) => {
  const directory = tempDir(t, "amber-bank-publication-");
  const input = join(directory, "input.json");
  const output = join(directory, "output.json");
  const source = {
    cutoffUtc: "2026-12-02T21:00:00Z",
    rows: [{
      ticker: "TEST", cik: "0000000001", securityId: "NYSE:TEST",
      accession: "0000000001-26-000001", financialPeriod: "2026-09-30",
      filingAcceptedAt: "2026-12-02T20:59:59Z",
      formation: { date: "2026-12-02", close: 50 },
      tangibleBookPerShare: 40, normalizedReturnOnTangibleEquity: 0.12, payoutRatio: 0.45,
    }],
  };
  function publish() {
    writeFileSync(input, JSON.stringify(source));
    return spawnSync(process.execPath, ["scripts/valuation-bank-publish.ts", input, output], { encoding: "utf8" });
  }
  const accepted = publish();
  assert.equal(accepted.status, 0, accepted.stderr);
  const book = readFileSync(output, "utf8");
  const [published] = JSON.parse(book).valuations;
  assert.equal(published.ticker, "TEST");
  assert.equal(published.filingAcceptedAt, "2026-12-02T20:59:59Z");
  assert.equal(published.comparison.price, 50);
  assert.equal(published.modelVersion, "bank-equity-v3");
  assert.equal(published.bank.franchiseRotcePersistence, measuredRotcePersistence);

  source.rows[0].filingAcceptedAt = source.cutoffUtc;
  const rejected = publish();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Invalid bank source identity or filing: TEST/);
  assert.equal(readFileSync(output, "utf8"), book);
});

test("bank annual earnings selection ignores interim facts repeated in a 10-K", () => {
  const script = `
import runpy
bank = runpy.run_path('scripts/valuation-bank-packet.py')
facts = [
  {'form': '10-K', 'start': '2025-01-01', 'end': '2025-03-31', 'filed': '2026-02-01', 'accn': 'quarter'},
  {'form': '10-K', 'start': '2025-01-01', 'end': '2025-12-31', 'filed': '2026-02-01', 'accn': 'annual'},
]
tags = {'NetIncomeLossAvailableToCommonStockholdersBasic': {'units': {'USD': facts}}}
assert [item['accession'] for item in bank['annual_filings'](tags, '2026-12-02')] == ['annual']
`;
  execFileSync("python3", ["-B", "-c", script]);
});

test("bank payout matches the original filing and weights three years by common earnings", () => {
  const script = `
import runpy
bank = runpy.run_path('scripts/valuation-bank-packet.py')
tag = 'PaymentsOfDividendsCommonStock'
period = dict(accn='annual', start='2024-01-01', end='2024-12-31', val=0)
facts = [period, dict(period, accn='later', val=40), dict(period, start='2024-10-01', val=30)]
tags = {tag: {'units': {'USD': facts, 'shares': [dict(period, val=100)]}}}
def dividend():
    return bank['fact'](tags, [tag], 'USD', 'annual', '2024-12-31', '2024-01-01')
assert dividend()['value'] == 0
facts.append(dict(period, val=20))
assert dividend() is None
def payout(cash, income):
    return bank['historical_payout']([dict(commonDividendsPaidUsd=c, commonEarningsUsd=e) for c, e in zip(cash, income)])
assert payout([0, 20, 40], [-10, 50, 110]) == (0.4, 'three-year-common-dividends-paid')
assert payout([0, 0, 0], [10, 10, 10])[0] == 0
for cash, income in [([0, None, 0], [10]*3), ([0, -1, 0], [10]*3), ([10]*3, [-10]*3),
                     ([11]*3, [10]*3), ([1, 1], [10, 10])]:
    assert payout(cash, income) == (0.45, 'default')
`;
  execFileSync("python3", ["-B", "-c", script]);
});
