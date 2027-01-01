from _valuation_loader import load_script
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
study = load_script("valuation-cloud-continuation.py")


class CloudContinuationTest(unittest.TestCase):
    def test_forecast_replays_without_any_outcome_files(self):
        predict = study["formation_forecasts"]
        read = predict.__globals__["read"]
        allowed = []
        def formation_only(name):
            allowed.append(name)
            self.assertEqual(name, "cloud-continuation-formation")
            return read(name)
        predict.__globals__["read"] = formation_only
        try:
            replay = predict()
        finally:
            predict.__globals__["read"] = read
        self.assertEqual(allowed, ["cloud-continuation-formation"])
        self.assertEqual(replay, read("cloud-continuation-forecast"))
        self.assertEqual(study["holdout_score"](replay), read("cloud-continuation-score"))

    def test_substitutions_preserve_frozen_baseline_and_sample(self):
        actual = study["attribute"]()
        self.assertEqual(actual, study["read"]("cloud-continuation-diagnostics"))
        for year, count in (("2015", 8), ("2021", 20)):
            self.assertEqual(len(actual[year]["rows"]), count)
            self.assertTrue(all(s["count"] == count for s in actual[year]["summary"].values()))
        # An operating cash shortfall can change the denominator through equity funding.
        forecast = dict(revenue=100., shares4=10., cash4=0., cashFlow5=0., continuation5=200.)
        inputs = dict(revenue=150., fcf=-10., dilutedShares=20.)
        value = study["diagnostic_value"]
        c = dict(price=10., debt=0.)
        self.assertLess(value(c, forecast, inputs, ("fcf",)), 20.)
        self.assertEqual(value(c, forecast, inputs, ("shares",)), 10.)
        self.assertEqual(value(c, forecast, inputs, ("revenue",)), 30.)
        self.assertEqual(value(c, forecast, inputs, ("revenue", "fcf", "shares")), 15.)
