import runpy
import unittest
from pathlib import Path

acquired_growth = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "scripts/valuation-acquired-growth.py"))["acquired_growth"]
PERIODS = {"current": {"end": "2026-09-30"}, "prior": {"end": "2025-09-30"}}
FILED = "2026-11-01"


def facts(**tags):
    return {tag: {"units": {"USD": [dict(zip(("start", "end", "val", "filed"), row)) for row in rows]}}
            for tag, rows in tags.items()}


ASSETS = [(None, "2025-09-30", 1000, "2025-11-01")]
PAID = "PaymentsToAcquireBusinessesNetOfCashAcquired"


class AcquiredGrowthTest(unittest.TestCase):
    def test_goodwill_from_a_share_funded_deal_is_material_at_the_threshold(self):
        def with_goodwill(after):
            return facts(Assets=ASSETS, Goodwill=[(None, "2025-09-30", 100, "2025-11-01"), (None, "2026-09-30", after, FILED)])
        self.assertEqual(acquired_growth(with_goodwill(300), PERIODS, FILED)["goodwillIncreaseUsd"], 200)
        self.assertIsNone(acquired_growth(with_goodwill(299), PERIODS, FILED))

    def test_trailing_cash_excludes_a_deal_that_closed_before_the_comparison(self):
        rows = [("2025-01-01", "2025-12-31", 500, "2026-02-01"), ("2026-01-01", "2026-09-30", 50, FILED)]
        self.assertEqual(acquired_growth(facts(Assets=ASSETS, **{PAID: rows}), PERIODS, FILED)["cashPaidForBusinessesUsd"], 550)
        earlier = [("2025-01-01", "2025-09-30", 500, "2025-11-01"), *rows]
        self.assertIsNone(acquired_growth(facts(Assets=ASSETS, **{PAID: earlier}), PERIODS, FILED))

    def test_a_fiscal_year_uses_its_own_annual_cash_flow(self):
        rows = [("2025-10-01", "2026-09-30", 400, FILED), ("2024-10-01", "2025-09-30", 0, "2025-11-01")]
        self.assertEqual(acquired_growth(facts(Assets=ASSETS, **{PAID: rows}), PERIODS, FILED)["shareOfPriorAssets"], 0.4)

    def test_later_filings_and_missing_assets_never_flag(self):
        late = [(None, "2026-09-30", 900, "2026-12-01")]
        self.assertIsNone(acquired_growth(facts(Assets=ASSETS, Goodwill=late), PERIODS, FILED))
        self.assertIsNone(acquired_growth(facts(Goodwill=[(None, "2026-09-30", 900, FILED)]), PERIODS, FILED))


if __name__ == "__main__":
    unittest.main()
