import runpy
import unittest


REPLAY = runpy.run_path("scripts/valuation-research-bank-filing-scope-parent.py")
PARENT = REPLAY["PARENT"]
TABLES = REPLAY["TABLES"]


class FilingScopeParentTests(unittest.TestCase):
    def test_dated_parent_company_ratio_ignores_charter_and_comparison(self):
        table = [
            [(2, 8, "At March 31, 2025"), (10, 12, "Minimum")],
            [(2, 4, "Company"), (6, 8, "Bank")],
            [(0, 1, "Common Equity Tier I Capital"), (3, 4, "23.33"), (4, 5, "%"),
             (7, 8, "15.66"), (8, 9, "%"), (11, 12, "7.00"), (12, 13, "%")],
        ]
        result = TABLES.parent_capital([table], "WABC", "WESTAMERICA BANCORPORATION", "2025-03-31", PARENT)
        self.assertEqual(result["ratioPct"], "23.33")
        self.assertIsNone(result["capitalUsdThousands"])
        self.assertIsNone(TABLES.parent_capital([table], "WABC", "WESTAMERICA BANCORPORATION", "2024-12-31", PARENT))

    def test_paired_cet1_amount_and_ratio_rows_keep_parent_scope(self):
        table = [
            [(0, 3, "(dollars in thousands)"), (3, 6, "March 31, 2020"), (9, 12, "December 31, 2019")],
            [(0, 3, "CET1 capital")],
            [(0, 3, "Synovus Financial Corp."), (4, 5, "3,744,415"), (10, 11, "3,743,459")],
            [(0, 3, "Synovus Bank"), (4, 5, "4,607,218"), (10, 11, "4,640,501")],
            [(0, 3, "CET1 capital ratio")],
            [(0, 3, "Synovus Financial Corp."), (3, 5, "8.70"), (5, 6, "%"), (9, 11, "8.95"), (11, 12, "%")],
            [(0, 3, "Synovus Bank"), (3, 5, "10.74"), (5, 6, "%"), (9, 11, "11.04"), (11, 12, "%")],
        ]
        result = TABLES.parent_capital([table], "SNV", "SYNOVUS FINANCIAL CORP", "2020-03-31", PARENT)
        self.assertEqual((result["capitalUsdThousands"], result["ratioPct"]), (3744415, "8.70"))
        self.assertEqual([item["row"] for item in result["evidence"]], [3, 6])

    def test_loan_subtotal_includes_covered_balance_only_with_reconciled_allowance(self):
        rows = [
            {"row": 1, "label": "Loans, excluding covered loans", "amount": 1500},
            {"row": 2, "label": "Covered loans", "amount": 250},
            {"row": 3, "label": "Allowance for loan and covered loan losses", "amount": -90},
            {"row": 4, "label": "Net loans", "amount": 1660},
        ]
        subtotal = REPLAY["filing_scope_subtotal"]
        self.assertEqual(subtotal(rows, "2014-03-31", 0)[:4], (1750, 90, 1660, 250))
        rows[1] = {**rows[1], "label": "Covered loans and lease finance receivables, net"}
        self.assertIsNone(subtotal(rows, "2014-03-31", 0))

    def test_covered_loan_note_reconciles_the_amount_net_of_purchase_discount(self):
        note = [
            [(2, 4, "March 31, 2014"), (6, 8, "December 31, 2013")],
            [(2, 8, "(Dollars in thousands)")],
            [(0, 1, "Gross covered loans"), (3, 4, "156,466"), (7, 8, "173,104")],
            [(0, 1, "Gross covered loans, net of discount"), (3, 4, "145,313"), (7, 8, "160,315")],
            [(0, 1, "Less: Allowance for covered loan losses"), (3, 4, "—"), (7, 8, "—")],
            [(0, 1, "Net covered loans"), (3, 4, "145,313"), (7, 8, "160,315")],
        ]
        read_note = REPLAY["covered_loan_note"]
        closing = read_note([note], "2014-03-31")
        self.assertEqual([closing[key] for key in ("gross", "allowance", "net")], [145313, 0, 145313])
        self.assertIsNone(read_note([note], "2014-06-30"))


if __name__ == "__main__":
    unittest.main()
