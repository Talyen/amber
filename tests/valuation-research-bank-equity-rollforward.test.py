import importlib.util
from pathlib import Path
import unittest


def load(name):
    path = Path(__file__).resolve().parents[1] / "scripts" / (name + ".py")
    spec = importlib.util.spec_from_file_location(name, path)
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    return script


equity = load("valuation-research-bank-equity-rollforward")
earnings = load("valuation-research-bank-acquisition-earnings")


class BankEquityRollforwardTests(unittest.TestCase):
    def test_filed_parent_column_excludes_noncontrolling_interest(self):
        statement = [
            "Consolidated Statements of Changes in Equity", "Non-", "Controlling", "Interests", "Total Equity",
            "Balance, December 31, 2024", "1,000", "25", "1,025",
            "Net income", "100", "2", "102",
            "Other comprehensive loss", "(", "10", ")", "—", "(10)",
            "Cash dividends on common stock", "(30)", "—", "(30)",
            "Balance, December 31, 2025", "1,060", "27", "1,087",
            "Consolidated Statements of Cash Flows",
        ]
        result = equity.annual_statement(statement, 2025, 1_000_000, 1_060_000, 100_000)
        self.assertEqual(result["status"], "reconciled")
        self.assertEqual(result["parentEquityColumnFromRight"], 3)
        self.assertEqual([row["amountUsd"] for row in result["movements"]], [100_000, -10_000, -30_000])

    def test_subtotals_and_small_presentation_residual_stay_separate(self):
        statement = [
            "Consolidated Statements of Changes in Shareholders’ Equity",
            "Balance at December 31, 2024", "1,000", "1,000",
            "Adoption of ASU No. 2022-2", "1",
            "Balances at January 1, 2025", "1,001", "1,001",
            "Net income", "100",
            "Other comprehensive loss", "(10)",
            "Comprehensive income", "90",
            "Cash dividends declared", "(30)",
            "Balance at December 31, 2025", "1,060", "1,060",
            "Consolidated Statements of Cash Flows",
        ]
        result = equity.annual_statement(statement, 2025, 1_000_000, 1_060_000, 100_000)
        self.assertEqual(result["status"], "reconciled")
        self.assertEqual(result["unallocatedPresentationResidualUsd"], -1_000)
        self.assertEqual(len(result["movements"]), 4)
        result = equity.annual_statement(statement, 2025, 1_000_000, 1_060_000, 99_000)
        self.assertEqual(result["status"], "filed-equity-or-income-does-not-close")

    def test_tangible_aggregation_requires_annual_continuity(self):
        first = {"status": "reconciled", "openingParentEquityUsd": 1000, "closingParentEquityUsd": 1100,
                 "movements": [{"category": "filedNetIncome", "amountUsd": 100}], "unallocatedPresentationResidualUsd": 0}
        second = {**first, "openingParentEquityUsd": 1100, "closingParentEquityUsd": 1200}
        open_ = {"commonBook": 900, "tangibleCommonEquity": 700}
        close = {"commonBook": 1150, "tangibleCommonEquity": 800}
        result = equity.aggregate([first, second], open_, close)
        self.assertEqual(result["changeInParentEquityOutsideCommonUsd"], -50)
        self.assertEqual(result["changeInDeductedIntangiblesUsd"], 150)
        self.assertEqual(result["changeInTangibleCommonEquityUsd"], 100)
        self.assertIsNone(equity.aggregate([first, {**second, "openingParentEquityUsd": 1200}], open_, close))

    def test_pro_forma_keeps_actual_filing_column_order(self):
        statement = [
            "Supplemental Pro Forma Combined Condensed Consolidated Results of Operations",
            "Results for the three and six months ended June 30, 2025 and 2024 as of January 1, 2024.",
            "It excludes $20,479 of merger-related expenses and $66,612 of Day 1 acquisition provision expense "
            "from the second quarter of 2025 and instead includes such expenses in the first quarter of 2024.",
            "2025", "2024", "2025", "2024",
            "Net income - pro forma", "$", "85,691", "$", "65,220", "$", "121,325", "$", "64,926",
            "It is impracticable to disclose standalone earnings.",
        ]
        by_period = earnings.rnst_pro_forma(statement, "June 30", (3, 6))
        self.assertEqual(by_period[1], {"months": 6, "2025NetIncomeUsdThousands": 121325, "2024NetIncomeUsdThousands": 64926})
        statement[3:5] = ["2024", "2025"]
        with self.assertRaisesRegex(ValueError, "Unexpected Renasant pro forma period columns"):
            earnings.rnst_pro_forma(statement, "June 30", (3, 6))


if __name__ == "__main__":
    unittest.main()
