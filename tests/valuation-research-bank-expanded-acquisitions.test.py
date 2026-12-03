import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-expanded-acquisitions.py"
spec = importlib.util.spec_from_file_location("bank_expanded_acquisitions", path)
bank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bank)


CASE = {"stock": 100, "cash": 20, "withholding": 0, "equity_awards": 5, "other": 0, "total": 125,
        "net": 100, "signed_goodwill": 25, "intangible": 10, "assets": 220, "liabilities": 118, "minority": 2,
        "booked_equity": 102_500, "equity_basis": "Purchase allocation"}


class ExpandedBankAcquisitionTests(unittest.TestCase):
    def test_booked_common_equity_controls_and_keeps_the_purchase_note_difference(self):
        result = bank.effects(**CASE)
        self.assertEqual(result["identifiedTangibleBookContributionUsd"], 67_500)
        self.assertEqual(result["equityIssuedMinusPurchaseNoteStockAndAwardsUsd"], -2_500)
        self.assertTrue(result["completePurchaseContribution"])

    def test_bargain_purchase_gain_increases_tangible_book(self):
        result = bank.effects(**{**CASE, "net": 130, "assets": 250, "signed_goodwill": -5})
        self.assertEqual(result["goodwillUsdThousands"], 0)
        self.assertEqual(result["bargainPurchaseGainUsdThousands"], 5)
        self.assertEqual(result["identifiedTangibleBookContributionUsd"], 97_500)

    def test_branch_net_liabilities_and_preexisting_acquisition_settlement(self):
        branch = bank.effects(**{**CASE, "stock": 0, "cash": 20, "equity_awards": 0, "total": 20,
                                "net": -5, "assets": 115, "booked_equity": None})
        self.assertEqual(branch["identifiedTangibleBookContributionUsd"], -35_000)
        self.assertTrue(branch["completePurchaseContribution"])
        settlement = bank.effects(**{**CASE, "cash": 15, "other": 5})
        self.assertFalse(settlement["completePurchaseContribution"])
        self.assertEqual(settlement["preexistingRelationshipOrContingentUsdThousands"], 5)

    def test_both_purchase_and_net_asset_paths_must_close(self):
        with self.assertRaisesRegex(ValueError, "Purchase consideration"):
            bank.effects(**{**CASE, "cash": 19})
        with self.assertRaisesRegex(ValueError, "Identifiable assets"):
            bank.effects(**{**CASE, "minority": 0})

    def test_fragments_preserve_loss_sign_start_and_filing_period(self):
        text = ("Total income consisting of net interest income and non-interest income of the acquired branches of "
                "Example was approximately $600,000 and net loss was approximately $115,000 from "
                "July 19, 2024 to December 31, 2024.")
        recorded = bank.acquired_earnings(text, "2024-07-19", "2024-12-31")
        self.assertEqual(len(recorded), 1)
        self.assertEqual(recorded[0]["netIncomeUsd"], -115_000)
        self.assertEqual(recorded[0]["totalNetInterestAndNoninterestIncomeUsd"], 600_000)
        self.assertEqual(bank.acquired_earnings(text, "2024-07-20", "2024-12-31"), [])
        with self.assertRaisesRegex(ValueError, "outside their stated period"):
            bank.acquired_earnings(text, "2024-07-19", "2024-09-30")


if __name__ == "__main__":
    unittest.main()
