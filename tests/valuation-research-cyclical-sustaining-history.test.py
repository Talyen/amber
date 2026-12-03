import runpy
import unittest


SCREEN = runpy.run_path("scripts/valuation-research-cyclical-sustaining-history.py")


class SustainingHistoryTests(unittest.TestCase):
    def test_percentage_with_separate_symbol_at_column_boundary(self):
        table = [
            [(2, 4, "Percent of 2010 Projected"), (6, 8, "Percent of 2009")],
            [(0, 1, "Project Category"), (2, 4, "Capital Spending"), (6, 8, "Capital Spending")],
            [(0, 1, "Regulatory"), (3, 4, "55"), (4, 5, "%"), (7, 8, "60"), (8, 9, "%")],
            [(0, 1, "Sustaining"), (3, 4, "30"), (4, 5, "%"), (7, 8, "30"), (8, 9, "%")],
            [(0, 1, "Income Improvement"), (3, 4, "15"), (4, 5, "%"), (7, 8, "10"), (8, 9, "%")],
        ]
        budget, actual = SCREEN["percent_of_capital_readings"](table, 1, 3, table[3], "2009-12-31")
        self.assertEqual((budget[0], budget[1]["periodEnd"], budget[1]["column"]),
                         ("outlookCapitalTable", "2010-12-31", 4))
        self.assertEqual((actual[0], actual[1]["periodEnd"], actual[1]["column"]),
                         ("classifiedCapitalTable", "2009-12-31", 8))
        self.assertEqual(actual[1]["printedAmount"], "30%")
        self.assertEqual(actual[1]["printedUnit"], "percent-of-capital")

    def test_actual_group_uses_its_maintenance_subcolumn_and_monetary_caption(self):
        table = [
            [(0, 1, "(in millions)"), (1, 10, "2018 Actual"), (11, 20, "2019 Estimate (1)")],
            [(1, 4, "Maintenance"), (4, 7, "Growth"), (7, 10, "Total"),
             (11, 14, "Maintenance"), (14, 17, "Growth"), (17, 20, "Total")],
            [(0, 1, "Petroleum"), (1, 2, "$"), (2, 3, "62"), (4, 5, "17"), (7, 8, "79"),
             (11, 12, "$"), (12, 13, "125"), (14, 15, "55"), (17, 18, "180")],
        ]
        [actual] = SCREEN["classified_columns"](table, 1, "2018-12-31")
        self.assertEqual((actual["label"], actual["capitalColumn"], actual["printedAmount"]),
                         ("Petroleum", "Maintenance", "62"))
        self.assertEqual(actual["printedScale"], 1000000)
        self.assertEqual(actual["periodMarkers"], ["2018 Actual"])

    def test_referenced_future_fiscal_year_remains_an_outlook(self):
        result = SCREEN["text_leads"]([
            "Our sustaining capital expenditures totaled $12.5 million during 2020.",
            "Our share for maintenance capital expenditures for 2021 is $200 million.",
        ], "2020")
        [actual] = result["actualCapitalWording"]
        [outlook] = result["outlookCapitalWording"]
        self.assertEqual(actual["firstMoneyMarker"], "$12.5 million")
        self.assertEqual(outlook["firstMoneyMarker"], "$200 million")
        self.assertFalse(outlook["containsRetrospectiveWording"])


if __name__ == "__main__":
    unittest.main()
