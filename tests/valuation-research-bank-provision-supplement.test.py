import runpy
import unittest


PROVISION = runpy.run_path("scripts/valuation-research-bank-provision-supplement.py")["dated_provision"]


class ProvisionSupplementTests(unittest.TestCase):
    def test_signed_recapture_requires_period_and_income_statement_anchors(self):
        table = [
            [(2, 3, "Three months ended March 31, 2025"), (5, 6, "Three months ended March 31, 2024")],
            [(0, 1, "Net interest income before (recapture of) provision for credit losses"),
             (2, 3, "110,444"), (5, 6, "112,461")],
            [(0, 1, "(Recapture of) provision for credit losses"), (2, 3, "(2,000)"), (5, 6, "—")],
            [(0, 1, "Net interest income after (recapture of) provision for credit losses"),
             (2, 3, "112,444"), (5, 6, "112,461")],
            [(0, 1, "Net income"), (2, 3, "51,095"), (5, 6, "48,554")],
        ]
        result = PROVISION([table], 110444000, 112444000, {51095000}, "2025-03-31", 1)
        self.assertEqual(result["amountUsd"], -2000000)
        self.assertEqual(result["incomeAnchorRows"], [5])
        self.assertIsNone(PROVISION([table], 110444000, 112444000, {51095000}, "2024-03-31", 1))
        self.assertIsNone(PROVISION([table], 110444000, 112444000, {48554000}, "2025-03-31", 1))
        zero = PROVISION([table], 112461000, 112461000, {48554000}, "2024-03-31", 1)
        self.assertEqual(zero["amountUsd"], 0)

    def test_credit_loss_expense_ties_to_net_income_with_a_currency_cell(self):
        table = [
            [(18, 21, "Three Months Ended March 31, 2025")],
            [(0, 3, "Net interest income"), (18, 20, "84,383")],
            [(0, 3, "Credit loss expense (benefit)"), (18, 20, "1,330")],
            [(0, 3, "Net interest income after credit loss expense (benefit)"), (18, 20, "83,053")],
            [(0, 3, "Net income"), (18, 19, "$"), (19, 20, "17")],
        ]
        result = PROVISION([table], 84383000, 83053000, {17000}, "2025-03-31", 1)
        self.assertEqual(result["amountUsd"], 1330000)


if __name__ == "__main__":
    unittest.main()
