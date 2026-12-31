from pathlib import Path
import runpy
import unittest
import xml.etree.ElementTree as ET

VERIFY = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-consolidated-revenue.py"))[
    "consolidated_statement_revenue"
]
XLINK = "{http://www.w3.org/1999/xlink}"


def make_link(edges):
    statement = ET.Element("calculationLink")
    for label in {label for edge in edges for label in edge}:
        ET.SubElement(statement, "loc", {XLINK + "href": "#us-gaap_" + label, XLINK + "label": label})
    for parent, child in edges:
        ET.SubElement(statement, "calculationArc", {XLINK + "from": parent, XLINK + "to": child, "weight": "1"})
    return statement


class ConsolidatedRevenueTests(unittest.TestCase):
    def test_reconstructed_earnings_use_filed_consolidated_revenue(self):
        parent = make_link([("Pretax", "Revenues"), ("Revenues", "Contracts")])
        tags = {"Revenues", "Contracts"}
        periods = {
            "current": {"start": "C", "end": "D", "revenue": 6},
            "prior": {"start": "A", "end": "B", "revenue": 5},
        }
        facts = {("us-gaap_Revenues", ("C", "D")): {(22, 0.5)}, ("us-gaap_Revenues", ("A", "B")): {(20, 0.5)}}
        fixed = VERIFY(periods, [parent], facts, tags, "Pretax")
        self.assertEqual((fixed["current"]["revenue"], fixed["prior"]["revenue"], fixed["revenueTag"]), (22, 20, "Revenues"))
        self.assertEqual(periods["current"]["revenue"], 6)
        self.assertIsNone(VERIFY(periods, [parent, make_link([("Pretax", "Contracts")])], facts, tags, "Pretax"))
        self.assertIsNone(VERIFY(periods, [make_link([("Pretax", "Revenues"), ("Pretax", "Contracts")])], facts, tags, "Pretax"))
        self.assertIsNone(VERIFY(periods, [parent], {}, tags, "Pretax"))
        facts[("us-gaap_Revenues", ("A", "B"))].add((25, 0.5))
        self.assertIsNone(VERIFY(periods, [parent], facts, tags, "Pretax"))


if __name__ == "__main__":
    unittest.main()
