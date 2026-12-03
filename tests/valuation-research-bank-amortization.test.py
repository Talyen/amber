import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-amortization.py"
spec = importlib.util.spec_from_file_location("amortization", path)
bank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bank)

PERIOD = ("2024-06-30", 2)


def table(body):
    return ("""
    <table>
      <tr><td>(Dollars in thousands)</td><td>Three Months Ended June 30, 2024</td>
          <td>Six Months Ended June 30, 2024</td></tr>
    """ + body + "</table>").encode()


class BankAmortizationTests(unittest.TestCase):
    def test_closed_classes_and_net_income_use_exact_ytd_column(self):
        subtotal = table("""
          <tr><td>Amortization expense for:</td></tr>
          <tr><td>Core deposit intangibles</td><td>50</td><td>95</td></tr>
          <tr><td>Customer relationship intangible</td><td>6</td><td>15</td></tr>
          <tr><td>Total intangible amortization</td><td>56</td><td>110</td></tr>
        """)
        net_income = table("""
          <tr><td>Net Income (GAAP)</td><td>5,100</td><td>10,000</td></tr>
          <tr><td>Plus: Intangible amortization (net of tax)</td><td>42</td><td>82</td></tr>
          <tr><td>Tangible net income (Non-GAAP)</td><td>5,142</td><td>10,082</td></tr>
        """)
        note, servicing, table_data = bank.PARSER.inspect(bank.SOURCE, subtotal + net_income, [PERIOD])
        proof = bank.component([("filing", note, servicing, table_data[PERIOD])], {110_000}, {12_000},
                               {10_000_000}, 10_000_000)
        self.assertEqual(proof["pretax"], 110_000)
        self.assertEqual(proof["filedNetProof"]["afterTax"], 82_000)
        self.assertTrue(proof["commonBasisMatched"])

    def test_mixed_servicing_policy_cannot_scope_generic_tag(self):
        html = table("""<tr><td>Intangible amortization</td><td>56</td><td>110</td></tr>""")
        html += b"<p>Other intangible assets consist of core deposit intangibles and mortgage servicing rights.</p>"
        note, servicing, tables = bank.PARSER.inspect(bank.SOURCE, html, [PERIOD])
        self.assertIsNone(note)
        self.assertEqual(bank.component([("filing", note, servicing, tables[PERIOD])], {110_000}, {12000},
                                        {10_000_000}, 10_000_000)["status"], "unresolved-pretax-expense-scope")

    def test_parent_income_bridge_cannot_migrate_to_different_common_earnings(self):
        html = table("""
          <tr><td>Net Income (GAAP)</td><td>5,000</td><td>10,000</td></tr>
          <tr><td>Intangible amortization</td><td>55</td><td>110</td></tr>
          <tr><td>Tax effect of amortization of intangibles</td><td>(14)</td><td>(28)</td></tr>
          <tr><td>Net income before amortization of intangibles</td><td>5,041</td><td>10,082</td></tr>
        """)
        note, servicing, tables = bank.PARSER.inspect(bank.SOURCE, html, [PERIOD])
        proof = bank.component([("filing", note, servicing, tables[PERIOD])], {110_000}, set(), {10_000_000}, 9_900_000)
        self.assertEqual(proof["filedNetProof"]["afterTax"], 82_000)
        self.assertFalse(proof["commonBasisMatched"])

    def test_annual_year_only_reconciliation_requires_both_exact_gaap_anchors(self):
        html = b"""
        <p>Other intangible assets consist of core deposit intangibles and customer relationship intangibles.</p>
        <table>
          <tr><td colspan="7">Return on average tangible shareholders' equity</td></tr>
          <tr><td>(Dollars in thousands)</td><td colspan="3">2024</td><td colspan="3">2023</td></tr>
          <tr><td>Net Income (GAAP) (A)</td><td>$</td><td>10,000</td><td></td><td>$</td><td>9,500</td><td></td></tr>
          <tr><td>Amortization of intangibles</td><td colspan="2">110</td><td></td><td colspan="2">96</td><td></td></tr>
          <tr><td>Tax effect of adjustment noted above (1)</td><td colspan="2">(28)</td><td></td><td colspan="2">(24)</td><td></td></tr>
          <tr><td>Tangible net income (Non-GAAP) (B)</td><td>$</td><td>10,082</td><td></td><td>$</td><td>9,572</td><td></td></tr>
        </table>
        """
        end = "2024-12-31"
        annual = (end, 4)
        note, servicing, tables = bank.PARSER.inspect(bank.SOURCE, html, [annual], annual_end=end)
        entry = [("annual filing", note, servicing, tables[annual])]
        proven = bank.component(entry, {110_000}, set(), {10_000_000}, 10_000_000)
        self.assertEqual(proven["filedNetProof"]["afterTax"], 82_000)
        rejected = bank.component(entry, {110_000}, set(), {10_100_000}, 10_000_000)
        self.assertIsNone(rejected["filedNetProof"])

    def test_interim_needs_current_comparative_and_original_annual(self):
        parts = {key: {"pretax": value} for key, value in (("annual", 300), ("current", 130), ("comparative", 90))}
        self.assertEqual(bank.trailing(2, parts, lambda part: part.get("pretax")), 340)
        self.assertEqual(bank.trailing(4, parts, lambda part: part.get("pretax")), 130)
        del parts["comparative"]
        self.assertIsNone(bank.trailing(2, parts, lambda part: part.get("pretax")))


if __name__ == "__main__":
    unittest.main()
