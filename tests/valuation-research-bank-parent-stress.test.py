from decimal import Decimal
import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-parent-stress.py"
spec = importlib.util.spec_from_file_location("bank_parent_stress", path)
bank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bank)


def balance_sheet(loan_rows):
    table = [[(1, 4, "March 31, 2025"), (5, 8, "December 31, 2024")]]
    table.extend([(0, 1, label), (1, 3, amount), (5, 7, amount)] for label, amount in loan_rows)
    table.extend([[(0, 1, label), (1, 2, "$"), (2, 3, "20,000"), (5, 6, "$"), (6, 7, "19,000")]
                  for label in ("Total assets", "Total liabilities and stockholders' equity")])
    return table


class ParentLoanStressTests(unittest.TestCase):
    def test_consolidated_assets_and_dated_column_anchor_the_portfolio(self):
        table = balance_sheet([("Loans held for sale", "15"), ("Loans and leases", "10,000"),
                               ("Less: Allowance for credit losses", "(110)"), ("Net loans and leases", "9,890")])
        result = bank.original_loans([table], 20_000_000, "2025-03-31")
        self.assertEqual(result["loansBeforeAllowanceUsdThousands"], 10_000)
        self.assertEqual(result["allowanceUsdThousands"], 110)
        self.assertEqual(result["netLoansUsdThousands"], 9_890)
        self.assertEqual(result["separatelyReportedLoansHeldForSaleUsdThousands"], 15)
        self.assertIsNone(bank.original_loans([table], 19_000_000, "2025-03-31"))
        self.assertIsNone(bank.original_loans([table], 20_000_000, "2025-06-30"))
        self.assertIsNone(bank.original_loans([table[:-1]], 20_000_000, "2025-03-31"))

    def test_covered_and_uncovered_loans_must_reconcile_separately(self):
        loan_rows = [("Total loans - excluding covered loans", "800"),
                     ("Less: Allowance for loan and lease losses - uncovered", "30"),
                     ("Net loans - excluding covered loans", "770"),
                     ("Covered loans", "100"), ("Less: Allowance for loan and lease losses - covered", "20"),
                     ("Net loans - covered", "80"), ("Net loans", "850")]
        result = bank.original_loans([balance_sheet(loan_rows)], 20_000_000, "2025-03-31")
        self.assertEqual(result["loansBeforeAllowanceUsdThousands"], 900)
        self.assertEqual(result["allowanceUsdThousands"], 50)
        self.assertEqual(result["reportedCoveredLoansUsdThousands"], 100)
        loan_rows[2] = ("Net loans - excluding covered loans", "769")
        loan_rows[5] = ("Net loans - covered", "81")
        self.assertIsNone(bank.original_loans([balance_sheet(loan_rows)], 20_000_000, "2025-03-31"))

    def test_allowance_stated_in_net_loan_label_is_verified_by_date(self):
        description = ("Loans receivable, net of allowance for credit losses of $90 and $85 as of "
                       "March 31, 2025 and December 31, 2024, respectively")
        result = bank.original_loans([balance_sheet([(description, "1,040")])], 20_000_000, "2025-03-31")
        self.assertEqual(result["loansBeforeAllowanceUsdThousands"], 1_130)
        self.assertIsNone(bank.original_loans([balance_sheet([(description, "1,040")])], 19_000_000, "2024-12-31"))

    def test_original_whole_dollars_remain_exact_in_thousands(self):
        table = balance_sheet([("Loans", "10,000"), ("Less allowance for loan losses", "(111)"), ("Loans, net", "9,889")])
        table[0][0] = (1, 4, "Mar 31, 2025")
        result = bank.original_loans([table], 20_000, "2025-03-31", recovered=True)
        self.assertEqual(result["statementUnits"], 1)
        self.assertEqual(result["allowanceUsdThousands"], 0.111)
        self.assertEqual(result["netLoansUsdThousands"], 9.889)
        self.assertIsNone(bank.original_loans([table], 20_000, "2024-03-31", recovered=True))

    def test_sensitivity_uses_the_same_parent_numerator_and_denominator(self):
        capital = {"capitalUsdThousands": 1000, "riskWeightedAssetsUsdThousands": 10_000,
                   "riskWeightedAssetsIntervalUsdThousands": None}
        self.assertEqual(bank.sensitivities(capital, bank.PARENT.CET1, 8_000)["scenarios"], [
            {"lossBasisPointsOfGrossLoans": 100, "lossUsdThousands": "80", "remainingCet1RatioPct": "9.2000"},
            {"lossBasisPointsOfGrossLoans": 300, "lossUsdThousands": "240", "remainingCet1RatioPct": "7.6000"},
        ])
        self.assertNotIn("scenarios", bank.sensitivities(capital, bank.PARENT.LEGACY, 8_000))
        self.assertNotIn("scenarios", bank.sensitivities({**capital, "riskWeightedAssetsUsdThousands": None},
                                                       bank.PARENT.CET1, 8_000))

    def test_negative_stressed_cet1_orders_and_rounds_the_ratio_interval(self):
        capital = {"capitalUsdThousands": 30, "riskWeightedAssetsUsdThousands": None,
                   "riskWeightedAssetsIntervalUsdThousands": ["300.1", "400.1"]}
        result = bank.sensitivities(capital, bank.PARENT.CET1, 5_000)
        low, high = map(Decimal, result["scenarios"][0]["remainingCet1RatioPctInterval"])
        self.assertLessEqual(low, Decimal(-2_000) / Decimal("300.1"))
        self.assertGreaterEqual(high, Decimal(-2_000) / Decimal("400.1"))
        self.assertLess(high, 0)


if __name__ == "__main__":
    unittest.main()
