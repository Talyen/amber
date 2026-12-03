import runpy
import unittest
from pathlib import Path

read_quarter = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-interim-income.py"))["reported_quarter"]


class ReportedQuarter(unittest.TestCase):
    def read(self, *, eps=2, heading="Condensed consolidated statement of comprehensive income", end="2026-12-02"):
        rows = [("For the quarter ended 30 September", "2026 $m", "2025 $m"),
                ("Total Revenue", 500, 450), ("Operating profit", 80, 65),
                ("Profit for the period", 60, 45), ("Diluted earnings per share", eps, 1.5),
                ("Diluted weighted average number of ordinary shares (millions)", 30, 30)]
        table = "".join("<tr>" + "".join(f"<td>{c}</td>" for c in row) + "</tr>" for row in rows)
        filing = {"accession": "A", "form": "6-K", "filed": "2026-10-20", "periodEnd": "2026-10-20"}
        return read_quarter(filing, {"report.htm": f"<p>{heading}</p><table>{table}</table>".encode()}, end, {})

    def test_currency_units_and_calendar_quarter(self):
        statement = self.read()
        self.assertEqual(statement["filing"]["periodEnd"], "2026-09-30")
        self.assertEqual(statement["periods"]["current"]["days"], 92)
        self.assertEqual(statement["periods"]["prior"]["revenue"], 450e6)
        self.assertEqual(statement["shares"]["current"], 30e6)
        self.assertEqual(statement["currency"], "USD")

    def test_conflicting_eps_non_gaap_and_stale_quarters(self):
        self.assertIsNone(self.read(eps=0.02))
        self.assertIsNone(self.read(heading="Adjusted income statement"))
        self.assertIsNone(self.read(end="2027-06-01"))
