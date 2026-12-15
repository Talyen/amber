import runpy
import unittest
from pathlib import Path

parser = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                            "scripts/valuation-foreign-comparative-tables.py"))["foreign_comparative_exhibit"]


def table(rows):
    return "<table>" + "".join("<tr>" + "".join(f"<td>{cell}</td>" for cell in row) + "</tr>" for row in rows) + "</table>"


class ForeignComparativeTables(unittest.TestCase):
    def read(self, eps=2.0, context="UNAUDITED CONSOLIDATED STATEMENT OF OPERATIONS", end="2026-12-02",
             period="September 30", filed="2026-11-19", revenue="500", extra_revenue=False, malformed=False):
        columns = [
            ["", "For the Three Months Ended", "For the Nine Months Ended"],
            ["", "September 30, 2025", "September 30, 2026", "September 30, 2026",
             "September 30, 2025", "September 30, 2026", "September 30, 2026"],
            ["", "RMB", "RMB", "US$", "RMB", "RMB", "US$"],
        ]
        income = columns + ([
            ["Net revenues", "400", "420", "63", "1200", "1300", "200"],
        ] if extra_revenue else []) + [
            ["Total net revenues", "450", revenue, "75", "1400", "1600", "240"],
            ["Income from operations", "(12)", "80", "12", "100", "200", "30"],
        ]
        earnings = columns + [
            ["Net income attributable to ordinary shareholders", "30", "40", "6", "120", "150", "22"],
            ["Weighted average number of ordinary shares used in calculating earnings (million shares)"],
            ["Diluted", "20", "20", "", "20", "20", ""],
            ["Earnings per share attributable to ordinary shareholders"],
            ["Diluted", "1.50", str(eps), "0.30", "6", "7.5", "1"],
        ]
        document = (f"<p>{context} (All amounts in millions, except per share data)</p>" +
                    table(income) + f"<p>{context} (Continued) (All amounts in millions)</p>" + table(earnings))
        document = document.replace("September 30", period)
        if malformed:
            document = document.replace("September 30, 2025", "2025").replace(
                "September 30, 2026", "2026")
        filing = {"accession": "A", "form": "6-K", "filed": filed, "periodEnd": filed}
        return parser(filing, {"result.htm": document.encode()}, end)

    def test_continuation_table_reconciles_ordinary_shares_in_both_periods(self):
        result = self.read()
        self.assertEqual(result["filing"]["periodEnd"], "2026-09-30")
        self.assertEqual(result["periods"]["current"]["revenue"], 500e6)
        self.assertEqual(result["periods"]["prior"]["operatingIncome"], -12e6)
        self.assertEqual(result["shares"]["current"], 20e6)
        self.assertEqual(result["currency"], "CNY")

    def test_period_year_comes_from_the_filing_and_handles_december_quarters(self):
        result = self.read(period="December 31", filed="2027-01-20", end="2027-01-31")
        self.assertEqual(result["periods"]["current"]["start"], "2026-10-01")
        self.assertEqual(result["periods"]["current"]["end"], "2026-12-31")

    def test_total_revenue_wins_over_a_component_and_blank_totals_are_rejected(self):
        result = self.read(extra_revenue=True)
        self.assertEqual(result["periods"]["current"]["revenue"], 500e6)
        self.assertIsNone(self.read(revenue="\u2014", extra_revenue=True))
        self.assertIsNone(self.read(revenue="", extra_revenue=True))
        self.assertIsNone(self.read(revenue="500)", extra_revenue=True))

    def test_header_without_dates_fails_safely(self):
        self.assertIsNone(self.read(malformed=True))

    def test_rejects_inconsistent_eps_adjusted_statements_and_stale_dates(self):
        self.assertIsNone(self.read(eps=5))
        self.assertIsNone(self.read(context="UNAUDITED NON-GAAP ADJUSTED RESULTS"))
        self.assertIsNone(self.read(end="2027-06-01"))


if __name__ == "__main__":
    unittest.main()
