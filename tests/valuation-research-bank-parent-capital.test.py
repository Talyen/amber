from decimal import Decimal
import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-parent-capital.py"
spec = importlib.util.spec_from_file_location("bank_parent_capital", path)
bank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bank)


class ParentCapitalTests(unittest.TestCase):
    def test_same_holding_company_and_period_are_required(self):
        row = {"RSSD9001": "123", "RSSD9999": "20140930", "BHCK2170": "1",
               "RSSD9017": "Parent", "BHCK8274": "200", "BHCKA223": "2000", "BHCK7206": "10.00",
               "BHCAP859": "125", "BHCAA223": "2500", "BHCAP793": "5.00"}
        exact = bank.historical_capital(row, "123", "2014-09-30")
        self.assertEqual(exact["capitalUsdThousands"], 200)
        self.assertEqual(exact["fields"]["ratio"], "BHCK7206")
        for invalid in ({"RSSD9001": "124"}, {"RSSD9999": "20140929"}, {"BHCK2170": ""}):
            with self.assertRaisesRegex(ValueError, "consolidated parent"):
                bank.historical_capital({**row, **invalid}, "123", "2014-09-30")
        with self.assertRaisesRegex(ValueError, "fails reconciliation"):
            bank.historical_capital({**row, "BHCK7206": "10.01"}, "123", "2014-09-30")

    def test_regulator_cross_column_case_keeps_all_field_names(self):
        report = {"RSSD9001": "123", "RSSD9999": "20200331", "BHCK2170": "1", "RSSD9017": "Parent",
                  "BHCAP859": "", "BHCWP859": "100", "BHCAA223": "1000", "BHCAP793": "10.0000"}
        archived = bank.historical_capital(report, "123", "2020-03-31")
        self.assertEqual(archived["fields"], {
            "capital": "BHCWP859", "riskWeightedAssets": "BHCAA223", "ratio": "BHCAP793",
        })
        self.assertEqual(archived["status"], "numerically-reconciled-across-archive-columns")

    def test_consolidated_filing_uses_parent_and_printed_denominator(self):
        text = ("Common Equity Tier 1 Capital and Tier 1 Capital $ 2,000 $ 3,000 "
                "Total Capital $ 2,300 $ 3,400 Risk-Weighted Assets $ 20,000 $ 24,000 "
                "FHI's Key Regulatory Capital Ratios Common Equity Tier 1 Capital Ratio 10.00 % 12.50 %")
        result = bank.filing_capital("FHB", "2025-03-31", text)
        self.assertEqual(result["capitalUsdThousands"], 2000)
        self.assertEqual(result["riskWeightedAssetsUsdThousands"], 20000)
        self.assertIsNone(result["riskWeightedAssetsIntervalUsdThousands"])

    def test_reported_ratio_sets_an_interval_without_rounding_to_a_point(self):
        low, high = bank.ratio_bounds(2000, Decimal("10.00"))
        self.assertLess(low, 20_000)
        self.assertGreater(high, 20_000)
        result = bank.filing_capital(
            "HWC", "2025-03-31",
            "Tier 1 common equity capital (to risk weighted assets) Hancock Whitney Corporation "
            "6.50 % 14.48 % Hancock Whitney Bank 6.50 % 14.02 %",
        )
        self.assertEqual(result["ratioPct"], "14.48")
        self.assertIsNone(result["capitalUsdThousands"])
        self.assertIsNone(result["riskWeightedAssetsIntervalUsdThousands"])

    def test_glacier_annual_distinguishes_parent_charter_and_prior_year(self):
        text = (
            "The following tables illustrate the FRB’s adequacy guidelines and the Company’s and the Bank’s "
            "compliance with those guidelines: December 31, 2025 Actual Required for Capital Adequacy Purposes "
            "Total capital (to risk-weighted assets) Consolidated $ 3,401,511 14.76 % $ 1,843,428 8.00 % "
            "Tier 1 capital (to risk-weighted assets) Consolidated 2,929,300 12.71 % 1,382,571 6.00 % "
            "Common Equity Tier 1 (to risk-weighted assets) Consolidated 2,929,300 12.71 % 1,036,928 4.50 % "
            "Glacier Bank 2,916,743 12.67 % 1,035,920 4.50 % Tier 1 capital (to average assets) "
            "December 31, 2024 Actual Required for Capital Adequacy Purposes Common Equity Tier 1 "
            "(to risk-weighted assets) Consolidated 2,456,084 12.69 % 871,114 4.50 %"
        )
        original = bank.filing_capital("GBCI", "2025-12-31", text)

        self.assertEqual(original["capitalUsdThousands"], 2_929_300)
        self.assertEqual(original["ratioPct"], "12.71")
        self.assertIsNone(original["riskWeightedAssetsUsdThousands"])
        self.assertEqual(original["riskWeightedAssetsIntervalUsdThousands"], ["23042843.7500", "23042855.5556"])

        with self.assertRaisesRegex(ValueError, "Registered filing row missing"):
            bank.filing_capital("GBCI", "2025-12-31", text.replace(
                "Consolidated 2,929,300 12.71 % 1,036,928 4.50 % ", "", 1))

    def test_renasant_repeated_minimum_cannot_determine_the_denominator(self):
        text = ("December 31, 2025 Renasant Corporation: Tier 1 leverage ratio $ 2,424,528 9.61 % "
                "$ 1,261,164 5.00 % $ 1,008,931 4.00 % Common equity tier 1 capital ratio 2,424,528 "
                "11.24 % 1,402,647 6.50 % 1,510,543 7.00 % Tier 1 risk-based capital ratio 2,424,528 "
                "11.24 % 1,726,335 8.00 % 1,834,231 8.50 % Total risk-based capital ratio 3,190,074 "
                "14.78 % 1,261,164 10.00 % 2,265,815 10.50 %")
        result = bank.filing_capital("RNST", "2025-12-31", text)
        self.assertEqual(result["disputedRequirements"][0]["amountUsdThousands"], 1261164)
        low, high = map(Decimal, result["riskWeightedAssetsIntervalUsdThousands"])
        self.assertGreater(low, 21_579_170)
        self.assertLess(high, 21_579_200)
        self.assertIsNone(result["riskWeightedAssetsUsdThousands"])
        with self.assertRaisesRegex(ValueError, "differs from the reviewed"):
            bank.filing_capital("RNST", "2025-12-31", text.replace("1,261,164 10.00", "1,261,165 10.00"))

    def test_archive_differences_do_not_override_original_statement(self):
        archive = {"capitalUsdThousands": 100, "riskWeightedAssetsUsdThousands": 1000, "ratioPct": "10.00"}
        filing = {"capitalUsdThousands": 99, "riskWeightedAssetsUsdThousands": None, "ratioPct": "10.52",
                  "riskWeightedAssetsIntervalUsdThousands": ["940.0", "942.0"]}
        self.assertEqual(bank.compare(archive, filing), {
            "capitalUsdThousands": -1, "ratioPct": "0.52", "archiveRiskWeightedAssetsOutsideFiledInterval": True,
        })

    def test_original_filing_must_predate_decision_and_its_date(self):
        cutoff = "2020-06-30T20:00:00Z"
        filing = {"acceptedAt": "2020-06-29T18:00:00Z", "filed": "2020-06-29"}
        self.assertTrue(bank.before_decision(filing, cutoff))
        self.assertFalse(bank.before_decision({**filing, "filed": "2020-06-30"}, cutoff))
        self.assertFalse(bank.before_decision({**filing, "acceptedAt": "2020-06-30T20:00:00Z"}, cutoff))


if __name__ == "__main__":
    unittest.main()
