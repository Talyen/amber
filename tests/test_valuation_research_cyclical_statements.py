from _valuation_loader import load_script
import unittest


STATEMENTS = load_script("valuation-research-cyclical-statements.py")


def monetary_row(label, current, prior="1"):
    return [(0, 2, label), (2, 4, current), (4, 6, prior)]


def fact(value):
    return {"unit": "USD", "start": "2020-01-01", "value": value}


class OriginalCyclicalStatementTests(unittest.TestCase):
    def test_operating_income_recovers_exact_reported_loss_from_the_annual_column(self):
        table = [
            [(0, 2, "In millions"), (2, 6, "Years ended December 31")],
            [(2, 4, "2020"), (4, 6, "2019")],
            monetary_row("Net sales", "3,930"),
            monetary_row("Operating (loss) income", "(333)"),
            monetary_row("(Loss) income before income taxes", "(415)"),
            monetary_row("Net (loss) income", "(320)"),
        ]
        anchors = {"revenue": [fact(3_930_000_000)], "operatingIncome": []}
        extract = STATEMENTS["operating_rows"]

        [statement] = extract(table, 1, "2020-12-31", anchors)

        self.assertEqual(statement["operatingIncome"]["value"], -333_000_000)
        self.assertFalse(statement["operatingIncomeTagAgrees"])
        self.assertEqual(extract(table, 1, "2020-09-30", anchors), [])
        self.assertEqual(extract(table, 1, "2020-12-31", {**anchors, "operatingIncome": [fact(-330_000_000)]}), [])

    def test_capex_includes_separately_printed_vies_and_keeps_turnarounds_separate(self):
        table = [
            [(0, 2, "In millions"), (2, 6, "Years ended December 31")],
            [(2, 4, "2020"), (4, 6, "2019")],
            [(0, 2, "Cash flows from operating activities")],
            monetary_row("Net cash provided by operating activities", "948"),
            [(0, 2, "Cash flows from investing activities")],
            monetary_row("Capital expenditures (excluding VIEs)", "(1,014)"),
            [(0, 2, "Capital expenditures of VIEs")],
            monetary_row("Diamond Green Diesel Holdings LLC (DGD)", "(523)"),
            monetary_row("Other VIEs", "(251)"),
            monetary_row("Deferred turnaround and catalyst cost expenditures (excluding VIEs)", "(623)"),
            monetary_row("Deferred turnaround and catalyst cost expenditures of DGD", "(25)"),
            monetary_row("Net cash used in investing activities", "(2,425)"),
            monetary_row("Net cash provided by (used in) financing activities", "2,077"),
        ]
        anchors = {"operatingCashFlow": [fact(948_000_000)], "ordinaryCapex": []}
        extract = STATEMENTS["investment_rows"]

        [statement] = extract(table, 1, "2020-12-31", anchors)

        self.assertEqual(statement["grossInvestmentOutflow"]["value"], 1_788_000_000)
        self.assertEqual([row["value"] for row in statement["separatelyReportedTurnaroundOutflows"]],
                         [-623_000_000, -25_000_000])
        self.assertEqual(extract(table, 1, "2020-12-31", {**anchors, "ordinaryCapex": [fact(2_436_000_000)]}), [])


if __name__ == "__main__":
    unittest.main()
