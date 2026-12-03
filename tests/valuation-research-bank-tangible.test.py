import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-tangible.py"
spec = importlib.util.spec_from_file_location("tangible", path)
tangible = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tangible)
PARSER = tangible.SOURCE.TABLES
DATE = "2024-06-30"


def filed_table(body):
    return ("""
    <table>
      <tr><td>(Dollars in thousands)</td><td>June 30, 2024</td><td>December 31, 2023</td></tr>
    """ + body + "</table>").encode()


class BankTangibleEquityTests(unittest.TestCase):
    def test_closes_to_known_common_book_and_restores_separately_deducted_servicing(self):
        raw = filed_table("""
          <tr><td>Total stockholders' equity</td><td>135</td><td>116</td></tr>
          <tr><td>Preferred stock</td><td>(15)</td><td>(15)</td></tr>
          <tr><td>Goodwill</td><td>(10)</td><td>(11)</td></tr>
          <tr><td>Other intangible assets</td><td>(5)</td><td>(7)</td></tr>
          <tr><td>Mortgage servicing rights</td><td>(5)</td><td>(4)</td></tr>
          <tr><td>Tangible common equity</td><td>100</td><td>79</td></tr>
        """)
        [reported], _ = tangible.TANGIBLE.inspect(PARSER, raw, DATE, 120_000, None)
        proof = tangible.canonical(reported, 120_000, {"Goodwill": [10_000]}, None)
        self.assertEqual(reported["reported"], 100_000)
        self.assertEqual(proof["tangibleCommonEquity"], 105_000)
        other, _ = tangible.TANGIBLE.inspect(PARSER, raw, "2023-12-31", 120_000, None)
        self.assertEqual(other, [])

    def test_requires_both_full_balance_totals_and_a_dated_amount(self):
        raw = filed_table("""
          <tr><td>Goodwill</td><td>10</td><td>11</td></tr>
          <tr><td>Other intangible assets, net</td><td>5</td><td>7</td></tr>
          <tr><td>Mortgage servicing asset, net</td><td>6</td><td>6</td></tr>
          <tr><td>Total assets</td><td>800</td><td>790</td></tr>
          <tr><td>Total liabilities and stockholders' equity</td><td>800</td><td>790</td></tr>
        """)
        _, [balance] = tangible.TANGIBLE.inspect(PARSER, raw, DATE, 120_000, 800_000)
        result = tangible.canonical(balance, 120_000, {"IntangibleAssetsNetExcludingGoodwill": [11_000]}, None)
        self.assertEqual(result["tangibleCommonEquity"], 105_000)
        _, missing = tangible.TANGIBLE.inspect(PARSER, raw.replace(b"' equity</td><td>800", b"' equity</td><td>801"),
                                               DATE, 120_000, 800_000)
        self.assertEqual(missing, [])

    def test_does_not_guess_where_filed_servicing_value_is_included(self):
        candidate = {"deductions": [{"kind": "combined", "amount": 15_000}]}
        result = tangible.canonical(candidate, 120_000, {"ServicingAsset": [5000]}, None)
        self.assertEqual(result["status"], "positive-servicing-disclosed-with-unresolved-deduction-scope")
        result = tangible.canonical(candidate, 120_000, {"Goodwill": [50_000]}, None)
        self.assertEqual(result["status"], "statement-and-tagged-balances-disagree")

    def test_blocks_conflicting_reconciliations(self):
        a = {"reported": 110}, {"status": "reconciled", "tangibleCommonEquity": 110}
        b = {"reported": 111}, {"status": "reconciled", "tangibleCommonEquity": 111}
        result = tangible.reconcile(120, 10, [a, b], [])
        self.assertEqual(result["status"], "conflicting-reported-tangible-common-equity")


if __name__ == "__main__":
    unittest.main()
