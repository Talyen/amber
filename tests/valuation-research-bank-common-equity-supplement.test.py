import importlib.util
from pathlib import Path
import unittest


PATH = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-common-equity-supplement.py"
SPEC = importlib.util.spec_from_file_location("bank_common_equity_supplement", PATH)
REPLAY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REPLAY)
BOOK, TABLES, TANGIBLE = REPLAY.BOOK, REPLAY.TABLES, REPLAY.TANGIBLE

PERIOD = "2025-03-31"
FACTS = {"Assets": [1_000_000], "Liabilities": [600_000], "StockholdersEquity": [400_000]}


def table(*rows):
    return "<table>" + "".join("<tr>" + "".join(f"<td>{cell}</td>" for cell in row) + "</tr>" for row in rows) + "</table>"


def balance(*capital, equity=400, date="March 31, 2025"):
    return table(
        ("In thousands", date, "December 31, 2024"),
        ("Total assets", 1000, 900),
        ("Total liabilities", 600, 550),
        ("Common stock", 50, 49),
        ("Additional paid-in capital", 100, 99),
        ("Retained earnings", 260, 210),
        ("Treasury stock", "(10)", "(8)"),
        *capital,
        ("Total stockholders' equity", equity, 350),
        ("Total liabilities and stockholders' equity", 1000, 900),
    )


def reconcile(*tables, facts=None):
    raw = ("<html><body>" + "".join(tables) + "</body></html>").encode()
    return BOOK.reconcile(TABLES, TANGIBLE.TANGIBLE, TANGIBLE.normalized_table, raw, PERIOD, FACTS if facts is None else facts)


class BankCommonEquitySupplementTests(unittest.TestCase):
    def test_all_common_equity_reconciles_the_full_original_balance(self):
        result = reconcile(balance())
        self.assertEqual(result["commonEquity"], 400_000)
        self.assertEqual(result["proof"]["attribution"][0]["basis"], "all-common-parent-equity-from-closed-statement")
        self.assertEqual(reconcile(balance(date="March 31, 2024"))["status"], "unresolved")
        self.assertEqual(reconcile(balance(equity=399))["status"], "unresolved")
        self.assertEqual(reconcile(balance(), facts={**FACTS, "StockholdersEquity": [390_000]})["status"], "unresolved")

    def test_preferred_value_needs_a_carrying_value_or_issuer_attribution(self):
        original = balance(("Preferred stock", 50, 25))
        facts = {"Assets": [1_000_000], "Liabilities": [550_000], "StockholdersEquity": [450_000],
                 "PreferredStockValue": [50_000]}
        original = original.replace("<td>600</td>", "<td>550</td>").replace("<td>400</td>", "<td>450</td>")
        self.assertIn("preferred-attribution-needs-independent-carrying-value-or-common-equity",
                      reconcile(original, facts=facts)["reasons"])
        bridge = table(
            ("In thousands", "3-31-25", "12-31-24"),
            ("Total stockholders' equity (GAAP)", 450, 350),
            ("Less: preferred stock", "(50)", "(25)"),
            ("Goodwill", "(20)", "(20)"),
            ("AOCI", 5, "(5)"),
            ("Tangible common equity, excluding AOCI", 385, 300),
        )
        accepted = reconcile(original, bridge, facts=facts)
        self.assertEqual(accepted["commonEquity"], 400_000)
        self.assertEqual(accepted["proof"]["preferredCarryingValue"], 50_000)
        self.assertEqual(reconcile(original, bridge.replace("3-31-25", "3-31-24"), facts=facts)["status"], "unresolved")
        self.assertEqual(reconcile(original, bridge.replace("(50)", "(40)"), facts=facts)["status"], "unresolved")
        self.assertEqual(reconcile(original, bridge.replace("preferred stock", "preferred stock liquidation preference"),
                                   facts=facts)["status"], "unresolved")

    def test_inclusive_equity_does_not_mix_permanent_or_redeemable_minority_claims(self):
        inclusive = table(
            ("In thousands", "March 31, 2025", "December 31, 2024"),
            ("Total assets", 1000, 900),
            ("Total liabilities", 550, 500),
            ("Redeemable noncontrolling interests", 25, 25),
            ("Common stock", 50, 49),
            ("Retained earnings", 350, 301),
            ("Total company's stockholders' equity", 400, 350),
            ("Noncontrolling interests", 25, 25),
            ("Total stockholders' equity", 425, 375),
            ("Total liabilities, redeemable noncontrolling interests and stockholders' equity", 1000, 900),
        )
        facts = {**FACTS, "Liabilities": [550_000], "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest": [425_000],
                 "RedeemableNoncontrollingInterestEquityCarryingAmount": [25_000], "MinorityInterest": [25_000]}
        observed = reconcile(inclusive, facts=facts)
        self.assertEqual(observed["commonEquity"], 400_000)
        self.assertEqual(observed["proof"]["minorityInterest"], 25_000)
        self.assertEqual(observed["proof"]["temporaryMinorityInterest"], 25_000)
        self.assertEqual(reconcile(inclusive.replace("Redeemable noncontrolling interests", "Redeemable preferred stock"),
                                   facts=facts)["status"], "unresolved")

    def test_balance_sheet_date_columns_survive_a_vertically_merged_header(self):
        original = ("<table><tr><td rowspan='2'>In thousands</td><td>March 31,</td><td>December 31,</td></tr>"
                    "<tr><td>2025</td><td>2024</td></tr>"
                    + balance().split("</tr>", 1)[1])
        self.assertEqual(reconcile(original)["commonEquity"], 400_000)
        swapped = original.replace("<td>2025</td><td>2024</td>", "<td>2024</td><td>2024</td>")
        self.assertEqual(reconcile(swapped)["status"], "unresolved")


if __name__ == "__main__":
    unittest.main()
