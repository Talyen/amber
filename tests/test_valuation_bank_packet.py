import importlib.util
from pathlib import Path
import unittest


def load_bank_packet():
    path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-bank-packet.py"
    spec = importlib.util.spec_from_file_location("valuation_bank_packet", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


bp = load_bank_packet()


def usd_fact(val, accn="0001-26-000001", end="2026-09-30", start=None):
    row = {"val": val, "accn": accn, "end": end}
    if start is not None:
        row["start"] = start
    return {"units": {"USD": [row]}}


class BankTangibleEquityTest(unittest.TestCase):
    def test_direct_preferred_and_intangibles(self):
        tags = {
            "StockholdersEquity": usd_fact(100_000),
            "PreferredStockValue": usd_fact(10_000),
            "Goodwill": usd_fact(15_000),
            "IntangibleAssetsNetExcludingGoodwill": usd_fact(5_000),
        }
        value, evidence = bp.tangible_equity(tags, "0001-26-000001", "2026-09-30")
        self.assertEqual(value, 70_000)
        self.assertEqual(evidence["preferred"]["tag"], "PreferredStockValue")

    def test_reconciles_preferred_from_combined_common_stock_components(self):
        # Matches Bank of America Q3 2026 structure where preferred stock is omitted from us-gaap.
        tags = {
            "StockholdersEquity": usd_fact(296_749),
            "CommonStocksIncludingAdditionalPaidInCapital": usd_fact(8_210),
            "RetainedEarningsAccumulatedDeficit": usd_fact(278_813),
            "AccumulatedOtherComprehensiveIncomeLossNetOfTax": usd_fact(-15_270),
            "DividendsPreferredStockCash": usd_fact(1_143, start="2026-01-01"),
            "Goodwill": usd_fact(69_021),
            "IntangibleAssetsNetExcludingGoodwill": usd_fact(1_800),
        }
        value, evidence = bp.tangible_equity(tags, "0001-26-000001", "2026-09-30")
        self.assertEqual(evidence["preferred"]["value"], 24_996)
        self.assertEqual(evidence["preferred"]["derivedFrom"], "stockholders-equity-minus-common-components")
        self.assertEqual(value, 296_749 - 24_996 - 69_021 - 1_800)

    def test_reconciles_preferred_with_separate_par_apic_and_treasury(self):
        # Matches Wintrust Financial structure with CommonStockValue + APIC - TreasuryStock.
        tags = {
            "StockholdersEquity": usd_fact(7_289_546),
            "CommonStockValue": usd_fact(67_599),
            "AdditionalPaidInCapital": usd_fact(2_574_253),
            "RetainedEarningsAccumulatedDeficit": usd_fact(5_101_367),
            "AccumulatedOtherComprehensiveIncomeLossNetOfTax": usd_fact(-863_776),
            "TreasuryStockCommonValue": usd_fact(14_897),
            "DividendsPreferredStockCash": usd_fact(25_101, start="2026-01-01"),
            "Goodwill": usd_fact(804_661),
            "IntangibleAssetsNetExcludingGoodwill": usd_fact(110_033),
        }
        value, evidence = bp.tangible_equity(tags, "0001-26-000001", "2026-09-30")
        self.assertEqual(evidence["preferred"]["value"], 425_000)
        self.assertEqual(value, 7_289_546 - 425_000 - 804_661 - 110_033)

    def test_rejects_reconciled_preferred_when_disqualifying_equity_tag_present(self):
        tags = {
            "StockholdersEquity": usd_fact(100_000),
            "CommonStockValue": usd_fact(10_000),
            "AdditionalPaidInCapital": usd_fact(20_000),
            "RetainedEarningsAccumulatedDeficit": usd_fact(55_000),
            "AccumulatedOtherComprehensiveIncomeLossNetOfTax": usd_fact(-5_000),
            "OtherStockholdersEquity": usd_fact(5_000),
            "DividendsPreferredStockCash": usd_fact(1_000, start="2026-01-01"),
            "Goodwill": usd_fact(10_000),
            "IntangibleAssetsNetExcludingGoodwill": usd_fact(2_000),
        }
        with self.assertRaises(bp.Unavailable):
            bp.tangible_equity(tags, "0001-26-000001", "2026-09-30")

    def test_rejects_positive_residual_without_preferred_corroboration(self):
        tags = {
            "StockholdersEquity": usd_fact(100_000),
            "CommonStocksIncludingAdditionalPaidInCapital": usd_fact(30_000),
            "RetainedEarningsAccumulatedDeficit": usd_fact(60_000),
            "AccumulatedOtherComprehensiveIncomeLossNetOfTax": usd_fact(0),
            "Goodwill": usd_fact(10_000),
            "IntangibleAssetsNetExcludingGoodwill": usd_fact(2_000),
        }
        with self.assertRaises(bp.Unavailable):
            bp.tangible_equity(tags, "0001-26-000001", "2026-09-30")

    def test_accepts_zero_residual_without_preferred_corroboration(self):
        tags = {
            "StockholdersEquity": usd_fact(90_000),
            "CommonStocksIncludingAdditionalPaidInCapital": usd_fact(30_000),
            "RetainedEarningsAccumulatedDeficit": usd_fact(65_000),
            "AccumulatedOtherComprehensiveIncomeLossNetOfTax": usd_fact(-5_000),
            "Goodwill": usd_fact(10_000),
            "IntangibleAssetsNetExcludingGoodwill": usd_fact(2_000),
        }
        value, evidence = bp.tangible_equity(tags, "0001-26-000001", "2026-09-30")
        self.assertEqual(evidence["preferred"]["value"], 0)
        self.assertEqual(value, 78_000)

    def test_combines_disjoint_finite_and_indefinite_intangibles(self):
        tags = {
            "StockholdersEquity": usd_fact(362_438),
            "PreferredStockIncludingAdditionalPaidInCapitalNetOfDiscount": usd_fact(20_045),
            "Goodwill": usd_fact(52_731),
            "FiniteLivedIntangibleAssetsNet": usd_fact(1_300),
            "IndefiniteLivedIntangibleAssetsExcludingGoodwill": usd_fact(1_300),
        }
        value, evidence = bp.tangible_equity(tags, "0001-26-000001", "2026-09-30")
        self.assertEqual(evidence["intangibles"]["value"], 55_331)
        self.assertEqual(value, 362_438 - 20_045 - 55_331)

    def test_accepts_goodwill_plus_finite_intangibles_when_indefinite_absent(self):
        tags = {
            "StockholdersEquity": usd_fact(180_000),
            "PreferredStockCarryingValue": usd_fact(18_000),
            "Goodwill": usd_fact(25_000),
            "FiniteLivedIntangibleAssetsNet": usd_fact(1_200),
        }
        value, evidence = bp.tangible_equity(tags, "0001-26-000001", "2026-09-30")
        self.assertEqual(evidence["preferred"]["tag"], "PreferredStockCarryingValue")
        self.assertEqual(evidence["intangibles"]["value"], 26_200)
        self.assertEqual(value, 180_000 - 18_000 - 26_200)

    def test_annual_earnings_selection_ignores_interim_facts_repeated_in_10k(self):
        facts = [
            {"form": "10-K", "start": "2025-01-01", "end": "2025-03-31", "filed": "2026-02-01", "accn": "quarter"},
            {"form": "10-K", "start": "2025-01-01", "end": "2025-12-31", "filed": "2026-02-01", "accn": "annual"},
        ]
        tags = {"NetIncomeLossAvailableToCommonStockholdersBasic": {"units": {"USD": facts}}}
        self.assertEqual([item["accession"] for item in bp.annual_filings(tags, "2026-12-02")], ["annual"])

    def test_payout_matches_original_filing_and_weights_three_years_by_earnings(self):
        tag = "PaymentsOfDividendsCommonStock"
        period = dict(accn="annual", start="2024-01-01", end="2024-12-31", val=0)
        facts = [period, dict(period, accn="later", val=40), dict(period, start="2024-10-01", val=30)]
        tags = {tag: {"units": {"USD": facts, "shares": [dict(period, val=100)]}}}
        dividend = lambda: bp.fact(tags, [tag], "USD", "annual", "2024-12-31", "2024-01-01")
        self.assertEqual(dividend()["value"], 0)
        facts.append(dict(period, val=20))
        self.assertIsNone(dividend())
        payout = lambda cash, income: bp.historical_payout(
            [dict(commonDividendsPaidUsd=c, commonEarningsUsd=e) for c, e in zip(cash, income)]
        )
        self.assertEqual(payout([0, 20, 40], [-10, 50, 110]), (0.4, "three-year-common-dividends-paid"))
        self.assertEqual(payout([0, 0, 0], [10, 10, 10])[0], 0)
        for cash, income in [
            ([0, None, 0], [10] * 3),
            ([0, -1, 0], [10] * 3),
            ([10] * 3, [-10] * 3),
            ([11] * 3, [10] * 3),
            ([1, 1], [10, 10]),
        ]:
            self.assertEqual(payout(cash, income), (0.45, "default"))


if __name__ == "__main__":
    unittest.main()
