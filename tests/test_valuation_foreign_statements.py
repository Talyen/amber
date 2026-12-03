import importlib.util
from datetime import datetime, timezone
from pathlib import Path
import runpy
import unittest

ROOT = Path(__file__).resolve().parents[1]
MODULE = runpy.run_path(str(ROOT / "scripts/valuation-foreign-statements.py"))
foreign_statement = MODULE["foreign_statement"]


def fact(start, end, value, accession="x", filed="2026-11-04"):
    return {"start": start, "end": end, "val": value, "accn": accession, "filed": filed}


def sample(form="6-K"):
    recent = {"form": [form], "acceptanceDateTime": ["2026-11-04T12:00:00Z"],
              "filingDate": ["2026-11-04"], "reportDate": ["2026-09-30"],
              "accessionNumber": ["x"], "primaryDocument": ["report.htm"]}
    spans = [("2026-07-01", "2026-09-30"), ("2025-07-01", "2025-09-30")]
    tree = {}
    for name, vals, unit in (
        ("RevenueFromContractWithCustomerExcludingAssessedTax", [100, 80], "USD"),
        ("OperatingIncomeLoss", [20, 10], "USD"), ("NetIncomeLoss", [15, 7], "USD"),
        ("WeightedAverageNumberOfDilutedSharesOutstanding", [10, 9], "shares"),
    ):
        tree[name] = {"units": {unit: [fact(*span, val) for span, val in zip(spans, vals)]}}
    return {"filings": {"recent": recent}}, {"facts": {"us-gaap": tree}}


class ForeignStatementsTest(unittest.TestCase):
    def check(self, catalog, facts, cutoff="2026-12-02T21:00:00+00:00"):
        return foreign_statement(None, None, {}, catalog, facts, datetime.fromisoformat(cutoff), "2026-12-02")

    def test_comparable_periods_and_diluted_shares(self):
        catalog, facts = sample()
        result = self.check(catalog, facts)
        self.assertEqual(result["filing"]["periodEnd"], "2026-09-30")
        self.assertEqual(result["periods"]["current"]["revenue"], 100)
        self.assertEqual(result["periods"]["prior"]["revenue"], 80)
        self.assertEqual(result["shares"]["current"], 10)
        self.assertEqual(result["currency"], "USD")

    def test_rejects_future_filing_and_ambiguous_facts(self):
        catalog, facts = sample()
        self.assertIsNone(self.check(catalog, facts, "2026-11-04T11:59:59+00:00"))
        rows = facts["facts"]["us-gaap"]["OperatingIncomeLoss"]["units"]["USD"]
        rows.append(fact("2026-07-01", "2026-09-30", 19))
        self.assertIsNone(self.check(catalog, facts))

    def test_does_not_substitute_a_newer_filing_for_previous_period(self):
        catalog, facts = sample()
        shares = facts["facts"]["us-gaap"]["WeightedAverageNumberOfDilutedSharesOutstanding"]["units"]["shares"]
        shares[1]["accn"] = "different"
        self.assertIsNone(self.check(catalog, facts))


@unittest.skipUnless(importlib.util.find_spec("lxml"), "Requires lxml")
class ForeignTableTest(unittest.TestCase):
    def test_quarter_table_and_eps_units(self):
        extract = runpy.run_path(str(ROOT / "scripts/valuation-foreign-exhibit-tables.py"))["foreign_exhibit"]
        document = """<html><head><meta charset="utf-8"></head><body><p>Interim condensed consolidated statement of operations
        (in € millions, except share and per share data)</p>
        <table><tr><td></td><td>Three months ended September 30,</td>
        <td>Nine months ended September 30,</td></tr>
        <tr><td>Note</td><td>2026</td><td>2025</td><td>2026</td><td>2025</td></tr>
        <tr><td>Revenue</td><td>20</td><td>4969</td><td>4272</td><td>14279</td><td>12655</td></tr>
        <tr><td>Operating income</td><td>672</td><td>582</td><td>2042</td><td>1497</td></tr>
        <tr><td>Net income attributable to owners of the parent</td><td>518</td><td>899</td><td>1784</td><td>1038</td></tr>
        <tr><td>Earnings per share attributable to owners of the parent</td></tr>
        <tr><td>Diluted</td><td>2.48</td><td>3.28</td><td>8.54</td><td>4.93</td></tr>
        <tr><td>Weighted-average ordinary shares outstanding</td></tr>
        <tr><td>Diluted</td><td>208578748</td><td>213789735</td><td>208917452</td><td>210636414</td></tr>
        </table></body></html>""".encode()
        filing = {"periodEnd": "2026-09-30", "accession": "x", "filed": "2026-10-22"}
        result = extract(filing, {"test.htm": document}, "2026-12-02")
        self.assertEqual(result["currency"], "EUR")
        self.assertEqual(result["shares"]["current"], 208578748)
        self.assertEqual(result["periods"]["current"]["operatingIncome"], 672_000_000)
        self.assertIsNone(extract(filing, {"test.htm": document.replace(b"208578748", b"208578")}, "2026-12-02"))
        self.assertIsNone(extract(filing, {"test.htm": document}, "2027-05-01"))
        self.assertIsNone(extract({**filing, "filed": "2026-09-29"}, {"test.htm": document}, "2026-12-02"))
        self.assertIsNone(extract(filing, {"test.htm": document.replace(b"<table>", b"<p>Non-GAAP results</p><table>", 1)}, "2026-12-02"))

    def test_two_tables_match_periods_currency_and_share_scale(self):
        extract = runpy.run_path(str(ROOT / "scripts/valuation-foreign-exhibit-tables.py"))["foreign_multicurrency_exhibit"]
        header = """<tr><td></td><td>For the three months ended September 30,</td>
          <td>For the nine months ended September 30,</td></tr>
          <tr><td></td><td>2025</td><td>2026</td><td>2025</td><td>2026</td></tr>
          <tr><td></td><td>RMB</td><td>RMB</td><td>US$</td><td>RMB</td><td>RMB</td><td>US$</td></tr>"""
        def line(label, vals):
            return "<tr><td>" + label + "</td>" + "".join("<td>" + str(val) + "</td>" for val in vals) + "</tr>"
        income = (line("Revenues", [108277, 108341, 16159, 307934, 326928, 48762]) +
                  line("Operating profit", [25026, 31164, 4647, 66905, 78494, 11708]) +
                  line("Net income", [29327, 29541, 4405, 74823, 69270, 10332]))
        common = (line("Net income attributable to ordinary shareholders", [29327, 29541, 4405, 74823, 69270, 10332]) +
                  line("Earnings per ordinary share:", []) +
                  line("-Diluted", [4.93, 5.01, .75, 12.60, 11.73, 1.75]) +
                  line("Weighted-average number of ordinary shares outstanding (in millions):", []) +
                  line("-Diluted", [5954, 5897, 5897, 5939, 5905, 5905]))
        doc = ("<html><body><p>Amounts in millions of RMB and US$</p><table>" + header + income +
               "</table><table>" + header + common + "</table></body></html>").encode()
        filing = {"periodEnd": "2026-11-19", "accession": "x", "filed": "2026-11-19"}
        result = extract(filing, {"test.htm": doc}, "2026-12-02")
        self.assertEqual(result["filing"]["periodEnd"], "2026-09-30")
        self.assertEqual(result["currency"], "CNY")
        self.assertEqual(result["shares"]["current"], 5_897_000_000)
        self.assertEqual(result["periods"]["current"]["operatingIncome"], 31_164_000_000)
        # Two adjacent tables must report the same net earnings.
        self.assertIsNone(extract(filing, {"test.htm": doc.replace(b"29541", b"29540", 1)}, "2026-12-02"))


if __name__ == "__main__":
    unittest.main()
