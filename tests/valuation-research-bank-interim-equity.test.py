import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-interim-equity.py"
spec = importlib.util.spec_from_file_location("bank_interim_equity", path)
interim = importlib.util.module_from_spec(spec)
spec.loader.exec_module(interim)


class BankInterimEquityTests(unittest.TestCase):
    def test_fiscal_to_date_crosses_repeated_quarter_subtotals(self):
        statement = [
            "Consolidated Statements of Changes in Shareholders’ Equity (Unaudited)",
            "Balance at January 1, 2025", "1,000",
            "Net income", "60", "Other comprehensive income", "10", "Comprehensive income", "70",
            "Cash dividends declared", "(20)", "Balance at March 31, 2025", "1,050",
            "Net income", "30", "Other comprehensive loss", "(5)", "Comprehensive income", "25",
            "Cash dividends declared", "(10)", "Balance at June 30, 2025", "1,065",
            "Consolidated Statements of Cash Flows",
        ]
        result = interim.interim_statement(statement, "2025-06-30", 1_000_000, 1_065_000, 90_000)
        self.assertEqual(result["status"], "reconciled")
        self.assertEqual(sum(m["amountUsd"] for m in result["movements"] if m["category"] == "filedNetIncome"), 90_000)
        self.assertEqual(len(result["movements"]), 6)
        self.assertEqual(interim.interim_statement(statement, "2025-06-30", 1_000_000, 1_065_000, 30_000)["status"],
                         "unreconciled-interim-equity")

    def test_compact_comprehensive_row_keeps_income_and_oci_independent(self):
        statement = [
            "Consolidated Statements of Stockholders’ Equity - Unaudited",
            "Shares", "Retained Earnings", "Accumulated Other Comprehensive Loss", "Total Stockholders’ Equity",
            "Balance at December 31, 2024", "1,000", "1,010", "(10)", "1,000",
            "Comprehensive income", "—", "60", "5", "65",
            "Dividends ($0.31 per share)", "—", "(20)", "—", "(20)",
            "Balance at March 31, 2025", "1,000", "1,050", "(5)", "1,045", "5",
            "Consolidated Statements of Cash Flows",
        ]
        result = interim.interim_statement(statement, "2025-03-31", 1_000_000, 1_045_000, 60_000)
        self.assertEqual(result["status"], "reconciled")
        self.assertEqual([(m["category"], m["amountUsd"]) for m in result["movements"]], [
            ("filedNetIncome", 60_000), ("otherComprehensiveIncome", 5_000), ("commonDividendsDeclared", -20_000),
        ])

    def test_legacy_comparative_filing_uses_current_fiscal_column(self):
        statement = [
            "Consolidated Statements of Changes in Shareholders’ Equity",
            "Six Months Ended", "June 30,", "2014", "2013",
            "Total shareholders’ equity at beginning of period", "1,000", "950",
            "Net income", "80", "50", "Other comprehensive income", "10", "20",
            "Cash dividends declared", "(25)", "(15)",
            "Total shareholders’ equity at end of period", "1,065", "1,005",
            "Consolidated Statements of Cash Flows",
        ]
        result = interim.interim_statement(statement, "2014-06-30", 1_000_000, 1_065_000, 80_000)
        self.assertEqual(result["status"], "reconciled")
        self.assertEqual(result["movements"][-1]["amountUsd"], -25_000)

    def test_fiscal_span_subtracts_formation_ytd_and_checks_every_seam(self):
        def record(open_, close, dividends):
            return {"status": "reconciled", "openingParentEquityUsd": open_, "closingParentEquityUsd": close,
                    "movements": [{"category": "commonDividendsDeclared", "amountUsd": dividends},
                                  {"category": "filedNetIncome", "amountUsd": close - open_ - dividends}],
                    "unallocatedPresentationResidualUsd": 0}

        start = record(1000, 1100, -20)
        end = record(1700, 1900, -30)
        annuals = [record(1000, 1300, -80), record(1300, 1700, -100)]
        got = interim.span_movements(annuals, start, end)
        self.assertEqual(got["openingParentEquityUsd"], 1100)
        self.assertEqual(got["closingParentEquityUsd"], 1900)
        self.assertEqual(got["movements"][0], {"category": "commonDividendsDeclared", "amountUsd": -190})
        self.assertIsNone(interim.span_movements(annuals, start, {**end, "openingParentEquityUsd": 1699}))

    def test_filed_precision_change_reconciles_only_matching_rounded_balances(self):
        before = {"period": "2017-12-31", "closingParentEquityUsd": 3_707_952_031, "statementUnits": 1}
        after = {"period": "2018-12-31", "openingParentEquityUsd": 3_707_952_000, "statementUnits": 1_000}
        result = interim.EQUITY.precision_join(before, after)
        self.assertEqual(result["amountUsd"], -31)
        self.assertIs(interim.EQUITY.precision_join(before, {**after, "statementUnits": 1}), False)
        self.assertIs(interim.EQUITY.precision_join(before, {**after, "openingParentEquityUsd": 3_707_951_000}), False)

    def test_retrospective_alignment_is_an_accounting_movement_on_the_exact_source_pair(self):
        def entry(access, opened, closed):
            return {"accession": access, "status": "reconciled", "openingParentEquityUsd": opened,
                    "closingParentEquityUsd": closed, "statementUnits": 1_000,
                    "movements": [{"category": "filedNetIncome", "amountUsd": closed - opened}],
                    "unallocatedPresentationResidualUsd": 0}

        prior, revised = interim.EWBC_RESTATEMENT
        years = [entry(prior, 800_000, 1_000_000), entry(revised, 1_050_000, 1_400_000)]
        start, end = entry("formation", 800_000, 900_000), entry("target", 1_400_000, 1_600_000)
        source = {"asPreviouslyReportedParentEquityUsd": 1_000_000,
                  "asRevisedParentEquityUsd": 1_050_000, "amountUsd": 50_000}
        result = interim.span_movements(years, start, end, restatement=source)
        self.assertEqual(result["filedRetrospectiveAccountingSeams"], [source])
        self.assertEqual(result["movements"], [{"category": "accountingTransitions", "amountUsd": 50_000},
                                              {"category": "filedNetIncome", "amountUsd": 650_000}])
        self.assertIsNone(interim.span_movements(years, start, end))
        self.assertIsNone(interim.span_movements(years, start, end, restatement={
            **source, "asPreviouslyReportedParentEquityUsd": 1_010_000}))

    def test_table_statement_keeps_parent_equity_separate_from_minority_equity(self):
        grid = [
            [(0, 1, "Retained earnings"), (1, 2, "Total common shareholders’ equity"),
             (2, 3, "Noncontrolling interests"), (3, 4, "Total shareholders’ equity")],
            [(0, 1, "Balance at February 28, 2025:"), (1, 2, "1,030"), (2, 3, "110"), (3, 4, "1,140")],
            [(0, 1, "Balance at March 31, 2025:"), (1, 2, "1,065"), (2, 3, "120"), (3, 4, "1,185")],
            [(0, 1, "Balance at December 31, 2024:"), (1, 2, "1,000"), (2, 3, "100"), (3, 4, "1,100")],
            [(0, 1, "Net income attributable to Example Corp and noncontrolling interest"),
             (1, 2, "60"), (2, 3, "20"), (3, 4, "80")],
            [(0, 1, "Other comprehensive income"), (1, 2, "10"), (2, 3, "0"), (3, 4, "10")],
            [(0, 1, "Cash dividends declared"), (1, 2, "(5)"), (2, 3, "0"), (3, 4, "(5)")],
            [(0, 1, "Balance at March 31, 2025:"), (1, 2, "1,065"), (2, 3, "120"), (3, 4, "1,185")],
        ]
        result = interim.table_statement([grid], "2025-03-31", 1_000_000, 1_065_000, 60_000)
        self.assertEqual(result["sourceColumn"]["heading"], "Total common shareholders’ equity")
        self.assertEqual(result["closingParentEquityUsd"], 1_065_000)
        self.assertIsNone(interim.table_statement([grid], "2025-03-31", 1_000_000, 1_065_000, 80_000))

    def test_undivided_profits_and_oci_split_a_filed_comprehensive_row(self):
        grid = [
            [(0, 1, "Stockholders' equity"), (1, 2, "Accumulated Other Comprehensive Income"),
             (2, 3, "Undivided Profits"), (3, 4, "Total")],
            [(0, 1, "Balance at December 31, 2024"), (1, 2, "10"), (2, 3, "990"), (3, 4, "1,000")],
            [(0, 1, "Comprehensive income"), (1, 2, "(5)"), (2, 3, "60"), (3, 4, "55")],
            [(0, 1, "Cash dividends declared"), (1, 2, "—"), (2, 3, "(10)"), (3, 4, "(10)")],
            [(0, 1, "Balance at March 31, 2025"), (1, 2, "5"), (2, 3, "1,040"), (3, 4, "1,045")],
        ]
        observed = interim.table_statement([grid], "2025-03-31", 1_000_000, 1_045_000, 60_000, scope=True)
        self.assertEqual(observed["filedComprehensiveIncomeComponents"][0]["netIncomeUsd"], 60_000)
        self.assertEqual(observed["filedComprehensiveIncomeComponents"][0]["otherComprehensiveIncomeUsd"], -5_000)
        grid[2][3] = (3, 4, "54")
        self.assertIsNone(interim.table_statement([grid], "2025-03-31", 1_000_000, 1_045_000, 60_000, scope=True))


if __name__ == "__main__":
    unittest.main()
