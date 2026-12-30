import math
from pathlib import Path
import runpy
import unittest

MODULE = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-noncontrolling-interest.py"))
parent_basis, outside_share = MODULE["parent_basis"], MODULE["outside_share"]
FILING = {"accession": "now", "filed": "2026-11-01"}
NOW, BEFORE = ("2026-07-01", "2026-09-30"), ("2025-07-01", "2025-09-30")
PERIODS = {key: {"start": span[0], "end": span[1], "days": 92, "revenue": 1000, "operatingIncome": income}
           for key, span, income in (("current", NOW, 200), ("prior", BEFORE, 100))}
SHARES = {"current": 10, "prior": 10, "logShareGrowth": 0}


def facts(unit="USD", **tags):
    return {tag: {"units": {unit: [{"start": span[0], "end": span[1], "val": value, "accn": accession, "filed": filed}
                                   for span, value, accession, filed in rows]}} for tag, rows in tags.items()}


def pair(now, before):
    return [(NOW, now, "now", "2026-11-01"), (BEFORE, before, "now", "2026-11-01")]


class NoncontrollingInterestTest(unittest.TestCase):
    def test_outside_profit_leaves_operating_income_in_both_periods(self):
        tree = facts(ProfitLoss=pair(160, 80), NetIncomeLoss=pair(120, 70))
        periods, shares, evidence = parent_basis(tree, PERIODS, SHARES, FILING)
        self.assertAlmostEqual(periods["current"]["operatingIncome"], 160)
        self.assertAlmostEqual(periods["prior"]["operatingIncome"], 90)
        self.assertEqual(evidence["reportedOperatingIncome"], {"current": 200, "prior": 100})
        self.assertEqual(shares, SHARES)

    def test_a_large_nonoperating_gain_does_not_remove_more_than_the_outside_share(self):
        tree = facts(ProfitLoss=pair(800, 80), NetIncomeLoss=pair(600, 80))
        self.assertAlmostEqual(outside_share(tree, PERIODS["current"], FILING), 0.25)

    def test_tagged_outside_income_is_the_fallback_and_outside_losses_change_nothing(self):
        tagged = facts(NetIncomeLossAttributableToNoncontrollingInterest=pair(50, -20))
        periods, _, evidence = parent_basis(tagged, PERIODS, SHARES, FILING)
        self.assertEqual(evidence["outsideShare"], {"current": 0.25, "prior": 0})
        self.assertEqual(periods["prior"]["operatingIncome"], 100)

    def test_missing_or_later_values_leave_the_filing_unchanged(self):
        late = facts(ProfitLoss=[(NOW, 160, "later", "2026-12-01"), (BEFORE, 80, "now", "2026-11-01")], NetIncomeLoss=pair(120, 70))
        for tree in ({}, late, facts(ProfitLoss=pair(120, 70), NetIncomeLoss=pair(120, 70))):
            self.assertEqual(parent_basis(tree, PERIODS, SHARES, FILING), (PERIODS, SHARES, None))

    def test_one_diluted_count_that_includes_outside_units_uses_basic_shares(self):
        tree = {**facts(ProfitLoss=pair(160, 80), NetIncomeLoss=pair(80, 40)),
                **facts("shares", WeightedAverageNumberOfSharesOutstandingBasic=pair(10, 11))}
        counts = {"current": 10.1, "prior": 25, "logShareGrowth": math.log(10.1 / 25)}
        periods, shares, evidence = parent_basis(tree, PERIODS, counts, FILING)
        self.assertEqual((shares["current"], shares["prior"], evidence["basicSharesUsed"]), (10.1, 11, "prior"))
        self.assertAlmostEqual(shares["logShareGrowth"], math.log(10.1 / 11))
        self.assertAlmostEqual(periods["prior"]["operatingIncome"], 60)
        # A split after the filing scales both counts, so the basic count must follow it.
        split = {**counts, "current": 20.2, "prior": 50, "splitScale": 2}
        self.assertEqual(parent_basis(tree, PERIODS, split, FILING)[1]["prior"], 22)

    def test_outside_profit_stays_when_both_diluted_counts_include_outside_units(self):
        tree = {**facts(ProfitLoss=pair(160, 80), NetIncomeLoss=pair(80, 40)),
                **facts("shares", WeightedAverageNumberOfSharesOutstandingBasic=pair(10, 10))}
        counts = {"current": 25, "prior": 25, "logShareGrowth": 0}
        self.assertEqual(parent_basis(tree, PERIODS, counts, FILING), (PERIODS, counts, None))


if __name__ == "__main__":
    unittest.main()
