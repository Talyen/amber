import runpy
import unittest
from copy import deepcopy
from pathlib import Path


model = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-research-operating-per-share.py"))


def issuer(ticker, weight, share_growth):
    return {
        "issuerId": ticker, "ticker": ticker, "weight": weight, "formationClose": 100,
        "facts": {"current": {"days": 365, "operatingIncome": 20, "revenue": 100}},
        "signals": {"revenueGrowth": 0.1, "marginGrowth": 0},
        "shareEvidence": {"logShareGrowth": share_growth} if share_growth is not None else None,
    }


class FormationForecastsTest(unittest.TestCase):
    def test_current_and_historical_forecasts_match_on_comparable_shares(self):
        current = [issuer("A", 60, 0), issuer("B", 30, 0.03), issuer("C", 10, None)]
        historical = deepcopy(current)
        day = "2020-12-31"
        live = model["forecast_current_operators"](current, day)
        _, replay = model["forecast_operators"](historical, day, use_comparable_shares=True)
        self.assertEqual([row["forecasts"] for row in live], [row["forecasts"] for row in replay])
        self.assertEqual([row["features"][-1] for row in live], [0, 0.03, 0])
        self.assertIs(type(live[2]["features"][-1]), int)
        self.assertIs(type(replay[2]["features"][-1]), float)
        self.assertIn("logMultiplePremium", replay[0])
        self.assertNotIn("logMultiplePremium", live[0])

    def test_only_historical_forecasts_allow_an_unmeasured_share_reference(self):
        rows = [issuer("A", 100, None)]
        with self.assertRaisesRegex(ValueError, "positive formation weights"):
            model["forecast_current_operators"](rows, "2020-12-31")
        _, historical = model["forecast_operators"](rows, "2020-12-31")
        self.assertEqual(historical[0]["features"][-1], 0)
