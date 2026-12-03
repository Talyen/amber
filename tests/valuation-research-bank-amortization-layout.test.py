from pathlib import Path
import runpy
import unittest


LAYOUT = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" /
                            "valuation-research-bank-amortization-layout.py"))
INTERIM = ("2025-06-30", 2)
ANNUAL = ("2024-12-31", 4)
SERVICING = b"<p>The amortization of loan servicing rights is netted against loan servicing fee income.</p>"


def operating(label, section="Operating Activities"):
    return f"""
      <table>
        <tr><td>(Dollars in thousands)</td>
          <td>Three Months Ended June 30, 2025</td><td>Six Months Ended June 30, 2025</td></tr>
        <tr><td>{section}</td></tr>
        <tr><td>{label}</td><td>41</td><td>89</td></tr>
      </table>
    """.encode()


class OriginalLayoutTests(unittest.TestCase):
    def test_named_expense_requires_exact_ytd_tag_and_cash_or_income_statement(self):
        read = LAYOUT["glacier"]
        raw = operating("Amortization of core deposit intangibles")
        proof = read(raw, "filing", INTERIM, {89_000})
        self.assertEqual(proof["pretax"], 89_000)
        self.assertIsNone(proof["filedNetProof"])
        self.assertIsNone(read(raw, "filing", INTERIM, {41_000}))
        self.assertIsNone(read(raw, "filing", INTERIM, {89_000, 90_000}))
        self.assertIsNone(read(raw, "filing", INTERIM, set()))
        self.assertIsNone(read(operating("Amortization of core deposit intangibles", "Investing Activities"),
                               "filing", INTERIM, {89_000}))

    def test_combined_amortization_requires_a_separate_servicing_policy(self):
        read = LAYOUT["glacier"]
        raw = operating("Amortization of core deposit and other intangibles")
        self.assertIsNone(read(raw, "filing", INTERIM, {89_000}))
        proof = read(raw + SERVICING, "filing", INTERIM, {89_000})
        self.assertIsNotNone(proof["pretaxProof"][0]["separateServicingPolicy"])
        self.assertIsNone(read(operating("Amortization of mortgage servicing rights") + SERVICING,
                               "filing", INTERIM, {89_000}))

    def test_cvb_scopes_a_spaced_policy_without_allocating_parent_earnings_to_common(self):
        raw = b"""
          <p>Other intangible assets consist of core deposit intangible assets arising from business
          combinations and are amortized using an accelerated method over their estimated useful lives .</p>
          <table>
            <tr><td>(Dollars in thousands)</td><td>Year Ended December 31, 2024</td></tr>
            <tr><td>Net Income</td><td>200,716</td></tr>
            <tr><td>Amortization of intangible assets</td><td>5,324</td></tr>
            <tr><td>Tax effect of amortization of intangible assets</td><td>(1,574)</td></tr>
            <tr><td>Tangible net income</td><td>204,466</td></tr>
          </table>
        """
        read = LAYOUT["cvb"]
        amounts = {5_324_000}, {20_000}, {200_716_000}, 199_271_000
        proof = read(raw, "filing", ANNUAL, *amounts)
        self.assertEqual(proof["filedNetProof"]["afterTax"], 3_750_000)
        self.assertFalse(proof["commonBasisMatched"])
        mixed = b"<p>Other intangible assets also include mortgage servicing rights.</p>"
        self.assertNotIn("pretax", read(raw + mixed, "filing", ANNUAL, *amounts))


if __name__ == "__main__":
    unittest.main()
