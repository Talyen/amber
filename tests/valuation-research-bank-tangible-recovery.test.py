import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-tangible-recovery.py"
spec = importlib.util.spec_from_file_location("bank_tangible_recovery", path)
bank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bank)

ASSETS = 1_000_000
BOOK = 300_000
SHARES = 100_000
PERIOD = "2025-03-31"


def line(label, amount, right=3):
    return [(0, 1, label), (1, right, str(amount))]


def balance(heading, other="Core deposits and other intangible assets", servicing=False):
    return [[(0, 1, "Dollars in thousands"), (1, 4, heading)],
            line("Goodwill", 30), line(other, 10)] + (
        [line("Mortgage servicing rights, at fair value", 5)] if servicing else []
    ) + [line("Total assets", 1000), line("Total shareholders' equity", 300),
         line("Total liabilities and shareholders' equity", 1000)]


def reconciliation(heading=PERIOD, deduction=40, aggregate="Goodwill and core deposit intangible, net"):
    heading = "Mar 31, 2025" if heading == PERIOD else heading
    return [[(0, 1, "Dollars in thousands"), (1, 4, heading)],
            line("Total stockholders' equity", 300),
            [(0, 1, "Adjustments:")],
            line(aggregate, f"({deduction})"),
            [(0, 1, "Tangible stockholders' equity"), (1, 2, "$"), (2, 3, str(300 - deduction))]]


class BankTangibleRecoveryTests(unittest.TestCase):
    def test_consolidated_balance_and_abbreviated_or_numeric_date(self):
        facts = {"Assets": [ASSETS], "Goodwill": [30_000], "IntangibleAssetsNetExcludingGoodwill": [10_000]}
        for heading in ("Mar. 31, 2025", "03/31/2025"):
            result = bank.statement_recovery([balance(heading)], "", PERIOD, BOOK, SHARES, facts)
            self.assertEqual(result["tangibleCommonEquity"], 260_000)
            self.assertEqual(result["tangibleBookPerFiscalShare"], 2.6)
        self.assertEqual(bank.statement_recovery([balance("Mar 31, 2024")], "", PERIOD, BOOK, SHARES, facts)["status"],
                         "unresolved")
        self.assertEqual(bank.statement_recovery([balance("Mar 31, 2025")], "", PERIOD, 310_000, SHARES, facts)["status"],
                         "unresolved")

    def test_stated_combined_core_deposit_deduction_closes_the_narrow_label(self):
        tables = [balance("Mar 31, 2025", "Core deposit intangible, net")]
        facts = {"Assets": [ASSETS], "Goodwill": [30_000], "ServicingAssetAtFairValueAmount": [5_000]}
        without = bank.statement_recovery(tables, "", PERIOD, BOOK, SHARES, facts)
        self.assertIn("core-deposit-line-lacks-matching-issuer-tangible-reconciliation", without["reasons"])
        result = bank.statement_recovery([*tables, reconciliation()], "", PERIOD, BOOK, SHARES, facts)
        self.assertEqual(result["tangibleCommonEquity"], 260_000)
        self.assertIn("filed-deduction-ties-to-goodwill-and-core-deposit-intangible", result["scope"])

    def test_positive_servicing_requires_its_own_line_or_explicit_other_assets_placement(self):
        source = "Loan servicing rights are recorded in other assets in the Consolidated Balance Sheets."
        facts = {"Assets": [ASSETS], "Goodwill": [30_000], "ServicingAssetAtFairValueAmount": [5_000]}
        without = bank.statement_recovery([balance("Mar 31, 2025")], "", PERIOD, BOOK, SHARES, facts)
        self.assertIn("positive-servicing-disclosed-with-unresolved-deduction-scope", without["reasons"])
        notes = bank.statement_recovery([balance("Mar 31, 2025")], source, PERIOD, BOOK, SHARES, facts)
        self.assertEqual(notes["tangibleCommonEquity"], 260_000)
        separate = bank.statement_recovery([balance("Mar 31, 2025", servicing=True)], "", PERIOD, BOOK, SHARES, facts)
        self.assertEqual(separate["tangibleCommonEquity"], 260_000)
        self.assertIn("servicing-carrying-value-stated-separately", separate["scope"])

    def test_annual_year_only_heading_requires_annual_original_and_december_period(self):
        facts = {"Assets": [ASSETS], "Goodwill": [30_000]}
        table = balance("2025")
        result = bank.statement_recovery([table], "", "2025-12-31", BOOK, SHARES, facts, annual=True)
        self.assertTrue(result["balanceSheet"]["annualYearOnlyHeading"])
        self.assertEqual(bank.statement_recovery([table], "", "2025-12-31", BOOK, SHARES, facts)["status"], "unresolved")
        self.assertEqual(bank.statement_recovery([table], "", PERIOD, BOOK, SHARES, facts, annual=True)["status"], "unresolved")

    def test_keeps_the_one_display_unit_discrepancy_and_rejects_larger_differences(self):
        facts = {"Assets": [ASSETS], "Goodwill": [30_000], "IntangibleAssetsNetExcludingGoodwill": [10_000]}
        table = balance("Mar 31, 2025")
        accepted = bank.statement_recovery([table, reconciliation(deduction=41, aggregate="Goodwill and other intangibles")],
                                           "", PERIOD, BOOK, SHARES, facts)
        self.assertEqual(accepted["issuerAmountsMinusComponentBookUsd"], [-1000])
        self.assertEqual(accepted["tangibleCommonEquity"], 260_000)
        rejected = bank.statement_recovery([table, reconciliation(deduction=42, aggregate="Goodwill and other intangibles")],
                                           "", PERIOD, BOOK, SHARES, facts)
        self.assertIn("published-issuer-tangible-reconciliation-disagrees-with-balance-sheet", rejected["reasons"])


if __name__ == "__main__":
    unittest.main()
