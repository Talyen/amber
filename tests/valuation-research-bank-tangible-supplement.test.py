import importlib.util
from pathlib import Path
import unittest


PATH = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-tangible-supplement.py"
SPEC = importlib.util.spec_from_file_location("bank_tangible_supplement", PATH)
BANK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BANK)

PERIOD = "2025-06-30"
ASSETS = 1_000_000
BOOK = 300_000
SHARES = 100_000
FACTS = {"Assets": [ASSETS], "Goodwill": [30_000], "IntangibleAssetsNetExcludingGoodwill": [10_000]}


def original(*rows):
    return ("<html><body>" + "".join(rows) + "</body></html>").encode()


def table(*rows):
    return "<table>" + "".join("<tr>" + "".join(f"<td>{cell}</td>" for cell in row) + "</tr>" for row in rows) + "</table>"


def balance(asset_heading="Total assets", liabilities_heading="Total liabilities and equity", close=1000):
    return table(
        ("In thousands", "June 30, 2025", "December 31, 2024"),
        ("ASSETS", "", ""),
        ("Goodwill", 30, 20),
        ("Other intangible assets", 10, 9),
        (asset_heading, 1000, 980),
        ("LIABILITIES", "", ""),
        ("Total common equity", 300, 270),
        (liabilities_heading, close, 980),
    )


def bridge(deduction):
    return table(
        ("In thousands", "June 30, 2025", "December 31, 2024"),
        ("Total common equity (GAAP)", 300, 270),
        ("Less: Goodwill and intangibles", deduction, 29),
        ("Tangible common equity (Non-GAAP)", 300 - deduction, 241),
    )


class BankTangibleSupplementTests(unittest.TestCase):
    def test_requires_both_total_labels_and_the_same_printed_totals(self):
        accepted = BANK.reconcile_original(original(balance("TOTAL", "TOTAL")), PERIOD, BOOK, SHARES, FACTS)
        self.assertEqual(accepted["tangibleCommonEquity"], 260_000)
        for period, ending_assets in (("2025-03-31", 1000), (PERIOD, 999)):
            result = BANK.reconcile_original(original(balance("TOTAL", "TOTAL", ending_assets)), period, BOOK, SHARES, FACTS)
            self.assertEqual(result["status"], "unresolved")

    def test_rounded_servicing_only_closes_with_a_same_date_issuer_bridge(self):
        note = "<p>Mortgage servicing rights totaled $0.003 million at June 30, 2025.</p>"
        result = BANK.reconcile_original(original(balance(), bridge(37), note), PERIOD, BOOK, SHARES, FACTS)
        self.assertEqual(result["tangibleCommonEquity"], 263_000)
        self.assertEqual(result["servicingIncludedInOtherIntangibles"]["retainedServicing"], 3_000)
        for other in (note.replace("June 30", "March 31"), note.replace("$0.003", "$0.005")):
            invalid = BANK.reconcile_original(original(balance(), bridge(37), other), PERIOD, BOOK, SHARES, FACTS)
            self.assertIn("issuer-bridge-differs-without-reconciled-servicing-scope", invalid["reasons"])

    def test_dated_note_resolves_the_exact_precision_of_a_tagged_total(self):
        note = ("<p>Other intangible assets. As of June 30, 2025 and December 31, 2024, First Financial had "
                "$0.010 million and $0.009 million, respectively, of other intangible assets included in Other "
                "intangibles in the Consolidated Balance Sheets.</p>")
        facts = {**FACTS, "IntangibleAssetsNetExcludingGoodwill": [10_000]}
        deductions = [{"kind": "other", "amount": 10_400}]
        proof = BANK.normalize_rounding([BANK.SOURCE.NOTES.visible_blocks(original(note))[0]], facts, deductions, PERIOD)
        self.assertEqual(proof["notePrecisionUsd"], 1_000)
        self.assertEqual(proof["taggedAmount"], 10_000)
        self.assertEqual(facts["IntangibleAssetsNetExcludingGoodwill"], [10_400])
        facts["IntangibleAssetsNetExcludingGoodwill"] = [10_000]
        self.assertIsNone(BANK.normalize_rounding([BANK.SOURCE.NOTES.visible_blocks(original(note))[0]], facts,
                                                  [{"kind": "other", "amount": 10_600}], PERIOD))

    def test_core_deposits_need_the_dated_acquired_intangible_and_servicing_notes(self):
        notes = [
            "Note 8 — Goodwill and Other Intangible Assets",
            "Core Deposit Intangibles",
            "The following table presents the gross carrying amount of core deposit intangible assets and "
            "accumulated amortization as of June 30, 2025 and December 31, 2024:",
            "($ in thousands)", "June 30, 2025", "December 31, 2024",
            "Gross balance (1)", "$", "40", "$", "40",
            "Accumulated amortization (1)", "(30)", "(25)",
            "Net carrying balance (1)", "$", "10", "$", "15",
            "The fair value disclosure includes mortgage servicing rights that are included in Other assets.",
            "($ in thousands)", "June 30, 2025", "Carrying", "Amount",
            "Mortgage servicing rights", "$", "5", "$", "8",
        ]
        found = BANK.filed_core_deposits_and_servicing(notes, PERIOD)
        self.assertEqual(found["netCoreDepositIntangibles"], 10_000)
        self.assertEqual(found["carryingValueOfServicingInOtherAssets"], 5_000)
        self.assertIsNone(BANK.filed_core_deposits_and_servicing(notes[:-10], PERIOD))
        self.assertIsNone(BANK.filed_core_deposits_and_servicing(
            [text.replace("(30)", "(31)") for text in notes], PERIOD))


if __name__ == "__main__":
    unittest.main()
