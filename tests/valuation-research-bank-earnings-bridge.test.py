import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-earnings-bridge.py"
spec = importlib.util.spec_from_file_location("earnings_bridge", path)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

ACCESSION = "0000000000-24-000001"
START, END = "2024-01-01", "2024-06-30"


def tagged(unit, value):
    return {"units": {unit: [{"accn": ACCESSION, "start": START, "end": END, "val": value}]}}


def table(amount, below="", label="Net income allocated to common stockholders"):
    return f"""
    <table>
      <tr><td></td><td colspan="2">Three Months Ended June 30</td><td colspan="2">Six Months Ended June 30</td></tr>
      <tr><td>(Dollars in thousands)</td><td>2024</td><td>2023</td><td>2024</td><td>2023</td></tr>
      <tr><td>{label}</td><td>900</td><td>810</td><td>{amount}</td><td>1,580</td></tr>
      {below}
    </table>
    """.encode()


class BankCommonEarningsTests(unittest.TestCase):
    def test_six_month_column_has_its_own_dated_value(self):
        [evidence] = bridge.TABLES.candidates(table("(1,760)"), {(END, 2)})
        self.assertEqual(evidence["amount"], -1760)
        self.assertEqual(evidence["scale"], 1000)
        self.assertEqual(evidence["column"], 4)

    def test_preallocation_subtotal_is_withheld(self):
        html = table("1,760", "<tr><td>Less: earnings allocated to participating securities</td><td>12</td></tr>")
        self.assertEqual(bridge.TABLES.candidates(html, {(END, 2)}), [])

    def test_diluted_only_amount_cannot_prove_basic_income(self):
        html = table("1,760", label="Net income available to common shareholders, diluted")
        self.assertEqual(bridge.TABLES.candidates(html, {(END, 2)}), [])

    def test_uses_exact_accession_and_basic_eps(self):
        inputs = {"EarningsPerShareBasic": tagged("USD/shares", 0.88),
                  "WeightedAverageNumberOfSharesOutstandingBasic": tagged("shares", 2_000_000),
                  "NetIncomeLoss": tagged("USD", 1_780_000)}
        rows = bridge.TABLES.candidates(table("1,760"), {(END, 2)})
        self.assertEqual(bridge.corroborate(rows, inputs, ACCESSION, START, END)["amount"], 1_760_000)
        self.assertIsNone(bridge.corroborate(rows, inputs, "wrong-accession", START, END))
        inputs["NetIncomeLossAvailableToCommonStockholdersBasic"] = tagged("USD", 1_762_000)
        self.assertIsNone(bridge.corroborate(rows, inputs, ACCESSION, START, END))

    def test_note_route_rejects_participating_allocation_even_with_matching_rounded_eps(self):
        inputs = {"EarningsPerShareBasic": tagged("USD/shares", 0.88),
                  "WeightedAverageNumberOfSharesOutstandingBasic": tagged("shares", 2_000_000),
                  "NetIncomeLoss": tagged("USD", 1_760_000)}
        notes = [{"years": ["2024"]}]
        self.assertEqual(bridge.note_proof(notes, inputs, ACCESSION, START, END, END)["amount"], 1_760_000)
        inputs["UndistributedEarningsLossAllocatedToParticipatingSecuritiesBasic"] = tagged("USD", 2_000)
        self.assertIsNone(bridge.note_proof(notes, inputs, ACCESSION, START, END, END))

    def test_incorporated_annual_table_identifies_net_income_as_the_only_numerator(self):
        html = b"""
        <table>
          <tr><td>(Dollars in thousands)</td><td>2024</td></tr>
          <tr><td>Numerator</td></tr>
          <tr><td>Net income</td><td>1,760</td></tr>
          <tr><td>Denominator</td></tr>
          <tr><td>Basic earnings per common share - weighted average shares</td><td>2,000,000</td></tr>
          <tr><td>Earnings per share available to common shareholders</td></tr>
          <tr><td>Basic</td><td>0.88</td></tr>
        </table>
        """
        end = "2024-12-31"
        self.assertEqual(bridge.TABLES.candidates(html, {(end, 4)}), [])
        [evidence] = bridge.TABLES.candidates(html, {(end, 4)}, incorporated_annual_end=end)
        self.assertTrue(evidence["soleReportedNumerator"])
        with_adjustment = html.replace(b"<tr><td>Denominator", b"<tr><td>Less: preferred dividends</td><td>1</td></tr><tr><td>Denominator")
        self.assertEqual(bridge.TABLES.candidates(with_adjustment, {(end, 4)}, incorporated_annual_end=end), [])


if __name__ == "__main__":
    unittest.main()
