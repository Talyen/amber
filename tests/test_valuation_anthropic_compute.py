import json
from _valuation_loader import load_script
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
model = load_script("valuation-anthropic-compute.py")


class AnthropicComputeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.output = model["build"]()

    def test_commitments_reconcile_across_period_boundaries(self):
        floor = model["fixed_capacity"]
        self.assertAlmostEqual(floor(1), 70.7)
        annual_tail = (900.9 - 451.6) / 15
        self.assertAlmostEqual(sum(floor(i) for i in range(1, 6)) - .75 * annual_tail, 451.6)
        self.assertAlmostEqual(sum(floor(i) for i in range(1, 21)), 900.9)
        self.assertAlmostEqual(floor(20), .25 * annual_tail)
        self.assertEqual(floor(21), 0.)

    def test_compute_cost_and_cash_bridge(self):
        for scenario in self.output["scenarios"].values():
            cash = 244.6
            for row in scenario["annuals"]:
                demand = row["serving_compute"] + row["other_compute"]
                self.assertAlmostEqual(row["revenue"], row["consumption_revenue"] + row["subscription_revenue"])
                self.assertGreaterEqual(row["compute_cash"] + 1e-9, max(demand, row["assumed_capacity_floor"]))
                self.assertAlmostEqual(row["compute_cash"] - demand, row["unused_capacity_cost"])
                self.assertAlmostEqual(row["compute_cash"], row["assumed_capacity_floor"] +
                                       max(0., demand - row["usable_capacity"]))
                fcf = row["revenue"] - sum(row[k] for k in ("compute_cash", "noncompute_opex", "future_compensation", "tax", "reinvestment"))
                self.assertAlmostEqual(row["free_cash_flow"], fcf)
                if "equity_funding" in row:
                    cash += fcf + row["equity_funding"]
                    self.assertAlmostEqual(row["ending_cash_before_option_exercise"], cash)
                    self.assertGreaterEqual(cash, -1e-9)
            exercise = scenario["options_exercised"]
            self.assertAlmostEqual(scenario["year5_cash"], cash + exercise * model["OPTIONS"] * model["STRIKE"])
            shares = sum(model["SHARES"].values()) + exercise * model["OPTIONS"]
            shares += sum(row["new_financing_shares"] for row in scenario["annuals"][:5])
            self.assertAlmostEqual(shares, scenario["year5_diluted_shares"])

    def test_valuation_rolls_forward_to_exit_and_discounts_cash_once(self):
        for name, result in self.output["scenarios"].items():
            p = model["SCENARIOS"][name]
            flows = [row["free_cash_flow"] for row in result["annuals"]]
            discount = 1 + p["discount"]
            terminal = flows[20] / (p["discount"] - p["terminal"])
            continuation = sum(cash / discount**year for year, cash in enumerate(flows[5:20], 1))
            continuation += terminal / discount**15
            self.assertAlmostEqual(continuation, result["year5_continuation_value"])
            price = max(0., (result["year5_cash"] + continuation) / result["year5_diluted_shares"])
            self.assertAlmostEqual(price, result["five_year_per_share"])
            self.assertAlmostEqual(price / discount**model["DISCOUNT_YEARS"], result["current_per_share"])
        self.assertFalse(self.output["scenarios"]["stress"]["options_exercised"])
        self.assertTrue(self.output["scenarios"]["base"]["options_exercised"])

    def test_price_hurdles_and_portable_output(self):
        for hurdle in self.output["market_price_hurdles"].values():
            adjusted = model["adjust"](model["SCENARIOS"]["base"], "existing", hurdle["existing_volume_growth_shift"])
            self.assertAlmostEqual(model["value"](adjusted)["current_per_share"], hurdle["reference_price"])
        self.assertEqual(json.loads(model["REPORT"].read_text()), json.loads(json.dumps(self.output)))
