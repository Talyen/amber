import json
import runpy
import unittest


INTERIM = runpy.run_path("scripts/valuation-research-bank-interim-equity.py")
TABLES = runpy.run_path("scripts/read-valuation-bank-equity-table.py")
RECONCILE = TABLES["table_statement"]


def reconcile(tables, *args, **kwargs):
    return RECONCILE(tables, INTERIM["SOURCE"].TABLES, INTERIM["EQUITY"], "2025-03-31", *args, **kwargs)


class BankEquityTableTests(unittest.TestCase):
    def test_parent_equity_excludes_minority_from_printed_comprehensive_subtotal(self):
        table = [
            [(1, 2, "Retained Earnings"), (2, 3, "AOCI"), (3, 4, "Noncontrolling Interests"), (4, 5, "Total")],
            [(0, 1, "Balances at December 31, 2024"), (3, 4, "10"), (4, 5, "1,010")],
            [(0, 1, "Net income for the period"), (1, 2, "50"), (3, 4, "4"), (4, 5, "54")],
            [(0, 1, "Other comprehensive income"), (2, 3, "5"), (4, 5, "5")],
            [(0, 1, "Total Comprehensive Income"), (4, 5, "59")],
            [(0, 1, "Cash dividends declared"), (1, 2, "(25)"), (4, 5, "(25)")],
            [(0, 1, "Balances at March 31, 2025"), (3, 4, "14"), (4, 5, "1,044")],
        ]
        result = reconcile([table], 1_000_000, 1_030_000, 50_000)
        self.assertEqual(result["consolidatedComprehensiveSubtotals"][0]["lessNoncontrolling"], 4)
        self.assertEqual([movement["amountUsd"] for movement in result["movements"]], [50_000, 5_000, -25_000])
        self.assertIsNone(reconcile([table], 1_000_000, 1_030_000, 50_000, requires_zero_minority=(True, False)))

    def test_reported_comprehensive_components_stay_independent(self):
        table = [
            [(1, 2, "Undivided Profits"), (2, 3, "AOCI"), (3, 4, "Total"), (4, 5, "Notes")],
            [(0, 1, "Balance, December 31, 2024"), (3, 4, "1,000")],
            [(0, 1, "Comprehensive (loss) income"), (1, 2, "55"), (2, 3, "(5)"), (3, 4, "50")],
            [(0, 1, "Cash dividends declared"), (3, 4, "(15)")],
            [(0, 1, "Balance, March 31, 2025 (Unaudited)"), (3, 4, "1,035")],
        ]
        result = reconcile([table], 1_000_000, 1_035_000, 55_000)
        self.assertEqual([move["amountUsd"] for move in result["movements"]], [55_000, -5_000, -15_000])
        self.assertIn("filedComprehensiveIncomeComponents", json.dumps(result))
        self.assertIsNone(reconcile([table], 1_000_000, 1_035_000, 50_000))

    def test_adjacent_continuation_keeps_the_original_opening_balance(self):
        pages = [
            [
                [(1, 2, "Retained"), (2, 3, "Accumulated Other Comprehensive Income"), (3, 4, "Shareholders’ Equity")],
                [(1, 2, "Earnings")],
                [(0, 1, "Balance at December 31, 2024"), (3, 4, "1,000")],
            ],
            [
                [(0, 1, "Cumulative effect of adoption"), (3, 4, "(8)")],
                [(0, 1, "Adjusted"), (3, 4, "992")],
                [(0, 1, "Net earnings (unaudited)"), (3, 4, "18")],
                [(0, 1, "Change in unrealized gain in investment securities"), (2, 3, "10"), (3, 4, "10")],
                [(0, 1, "Balance at March 31, 2025"), (3, 4, "1,020")],
            ],
        ]
        result = reconcile(pages, 1_000_000, 1_020_000, 18_000)
        self.assertEqual(result["sourceColumn"]["closing"], [2, 5])
        self.assertEqual([move["amountUsd"] for move in result["movements"]], [-8_000, 18_000, 10_000])


if __name__ == "__main__":
    unittest.main()
