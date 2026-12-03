import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-acquisitions.py"
spec = importlib.util.spec_from_file_location("bank_acquisitions", path)
acquisitions = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acquisitions)


class BankAcquisitionTests(unittest.TestCase):
    def test_item_reference_in_a_different_section_is_not_a_heading(self):
        result = acquisitions.body_items([
            "Item 8.01 Other Events.",
            "Item 2.01 of this report was submitted in a prior filing.",
            "The board authorized repurchases.",
            "SIGNATURES",
            "Item 2.01 Completion of Acquisition or Disposition of Assets.",
        ])
        self.assertEqual(result["status"], "catalog-item-absent-from-primary")
        self.assertEqual(result["visibleItems"], ["8.01"])
        self.assertEqual(result["sections"], [])

    def test_split_item_heading_retains_the_agreement_cross_reference(self):
        result = acquisitions.body_items([
            "Item 1.01 Entry into a Material Definitive Agreement.",
            "An agreement was entered into.",
            "ITEM", "2.01.", "Completion of Acquisition or Disposition of Assets.",
            "The information set forth in Item 1.01 is hereby incorporated by reference.",
            "Item 9.01 Financial Statements and Exhibits.", "SIGNATURE",
        ])
        self.assertEqual(result["status"], "primary-item-present")
        self.assertTrue(result["sections"][0]["item101CrossReference"])

    def test_purchase_effect_requires_the_purchase_allocation_to_close(self):
        amounts = {"commonEquity": 900, "buyerCash": 100, "otherConsideration": 0, "total": 1000,
                   "netIdentifiable": 720, "goodwill": 280, "nonservicingIntangibles": 100}
        result = acquisitions.purchase_effect(amounts)
        self.assertEqual(result["acquisitionDateTangibleCommonEquityEffectUsdThousands"], 520)
        with self.assertRaisesRegex(ValueError, "do not reconcile"):
            acquisitions.purchase_effect({**amounts, "goodwill": 279})

    def test_separate_equity_conflict_withholds_attribution_to_book(self):
        amounts = {"commonEquity": 900, "buyerCash": 100, "otherConsideration": 0, "total": 1000,
                   "netIdentifiable": 720, "goodwill": 280, "nonservicingIntangibles": 100,
                   "separatelyReportedEquity": 901}
        result = acquisitions.purchase_effect(amounts)
        self.assertEqual(result["purchaseNoteEquityLessGoodwillAndIntangiblesUsdThousands"], 520)
        self.assertIsNone(result["acquisitionDateTangibleCommonEquityEffectUsdThousands"])

    def test_target_must_allow_both_the_financial_period_and_filing_vintage(self):
        first = {"filingPeriod": "2025-06-30", "filed": "2025-08-06"}
        amendment = {"filingPeriod": "2025-06-30", "filed": "2025-08-10"}
        next_quarter = {"filingPeriod": "2025-09-30", "filed": "2025-11-07"}
        reviews = [amendment, next_quarter, first]
        self.assertEqual(acquisitions.newest_review(reviews, "2025-06-30", "2025-08-06"), first)
        self.assertEqual(acquisitions.newest_review(reviews, "2025-06-30", "2026-03-02"), amendment)
        self.assertEqual(acquisitions.newest_review(reviews, "2025-09-30", "2025-11-07"), next_quarter)
        self.assertIsNone(acquisitions.newest_review(reviews, "2025-03-31", "2025-05-15"))

    def test_reported_book_change_keeps_purchase_effect_in_aggregate_units(self):
        positions = {
            "formation": {"status": "reconciled", "tangibleCommonEquity": 1_000_000},
            "target": {"status": "reconciled", "tangibleCommonEquity": 1_300_000},
        }
        bridge = [
            {"acquisitionDateTangibleCommonEquityEffectUsdThousands": 120},
            {"acquisitionDateTangibleCommonEquityEffectUsdThousands": -45},
        ]
        result = acquisitions.book_change(positions, bridge)
        self.assertEqual(result["observedFiveYearChangeUsd"], 300_000)
        self.assertEqual(result["identifiedPurchaseDateEffectsUsd"], 75_000)
        self.assertEqual(result["observedChangeLessIdentifiedPurchaseDateEffectsUsd"], 225_000)


if __name__ == "__main__":
    unittest.main()
