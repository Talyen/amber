"""Extend a frozen retrospective score using already verified earlier endpoints."""
import argparse
from datetime import date
import json
import math
from pathlib import Path
import runpy

SCRIPTS = Path(__file__).resolve().parent
COHORT = runpy.run_path(str(SCRIPTS / "valuation-research-lagged-cohort-score.py"))
SCORE, FIVE = COHORT["SCORE"], COHORT["FIVE"]
READ, HASH, CHECKED = COHORT["READ"], COHORT["HASH"], COHORT["CHECKED"]


def compare(registration, formation, comparison, freeze, forecast, actions, market, ledger,
            primary, prior_score, prior_forecast, prior_receipt):
    rules = READ(registration)
    initial = json.loads(CHECKED(primary, rules["primaryScoreSha256"]))
    old = json.loads(CHECKED(prior_score, rules["previousScoreSha256"]))
    old_forecast = json.loads(CHECKED(prior_forecast, rules["previousForecastSha256"]))
    receipt = json.loads(CHECKED(prior_receipt, rules["previousReceiptSha256"]))
    CHECKED(forecast, rules["forecastSha256"])
    CHECKED(market / "source-manifest.json", rules["marketManifestSha256"])
    if (receipt["objects"]["three-year-score.json"] != rules["previousScoreSha256"]
            or receipt["forecastSha256"] != rules["previousForecastSha256"]
            or old["forecastSha256"] != rules["previousForecastSha256"]
            or old["formation"] != rules["previousFormation"] or old["terminal"] != rules["anchor"]
            or initial["formation"] != rules["formation"] or initial["terminal"] != rules["terminal"]):
        raise ValueError("Prior endpoint or initial score disagrees with the registration")
    if not (date.fromisoformat(rules["previousFormation"]) < date.fromisoformat(rules["formation"])
            < date.fromisoformat(rules["anchor"]) < date.fromisoformat(rules["terminal"])):
        raise ValueError("The dates do not describe a transferable prior endpoint")
    original = {row["securityId"]: row for row in old_forecast["rows"]}
    previous = {(row["securityId"], row["ticker"]): row for row in old["cases"] if row["status"] == "priced"}
    if len(previous) != sum(row["status"] == "priced" for row in old["cases"]):
        raise ValueError("Duplicate previously priced security and ticker")
    initial_cases = {row["securityId"]: row for row in initial["cases"]}
    recovered, attempts = [], []
    original_price = FIVE["price"]

    def price(row, start, end, price_rules, market_dir, funds, actions_by_security, charts, leads, delistings, new_splits):
        value, status, evidence = original_price(row, start, end, price_rules, market_dir, funds,
                                                actions_by_security, charts, leads, delistings, new_splits)
        if status != "unresolved-original-class-history-through-june-2025":
            return value, status, evidence
        sid, ticker = row["securityId"], row["ticker"]
        old_case = previous.get((sid, ticker))
        old_row = original.get(sid)
        if old_case is None or old_row is None or old_row["issuerId"] != row["issuerId"]:
            return value, status, evidence
        previous_splits = old_case["confirmedSplits"]
        if (any(not rules["previousFormation"] < day <= rules["anchor"] or ratio <= 0
                for day, ratio in previous_splits.items())
                or not math.isclose(old_case["observedPrice"], old_case["fundClose"] * math.prod(previous_splits.values()))):
            raise ValueError(f"Inconsistent prior split evidence for {sid}")
        before = math.prod(ratio for day, ratio in previous_splits.items() if day <= start)
        after = math.prod(ratio for day, ratio in previous_splits.items() if day > start)
        prior = {"actual": old_case["observedPrice"] / before, "splitFactor": after}
        transferred = SCORE["price_from_prior_endpoint"](row, start, end, rules["anchor"], prior, funds,
                                                        market_dir / f"{ticker}.json", leads, delistings,
                                                        new_splits, price_rules)
        attempts.append({"securityId": sid, "ticker": ticker, "status": transferred[1]})
        if transferred[1] == "priced":
            recovered.append({"securityId": sid, "ticker": ticker, "priorAnchor": rules["anchor"],
                              "priorAnchorPrice": prior["actual"], "priorSplitFactor": after})
            return transferred
        return value, status, evidence

    result = COHORT["score"](formation, comparison, freeze, forecast, actions, market, ledger, price_fn=price)
    recovered_ids = {row["securityId"] for row in recovered}
    for case in result["cases"]:
        initial_case = initial_cases[case["securityId"]]
        if case["securityId"] not in recovered_ids and case != initial_case:
            raise ValueError(f"Non-recovered primary case changed: {case['securityId']}")
    result["role"] = rules["role"]
    result["transferRegistrationSha256"] = HASH(registration.read_bytes())
    result["primaryScoreSha256"] = rules["primaryScoreSha256"]
    result["previousScoreSha256"] = rules["previousScoreSha256"]
    result["transferAttempts"] = attempts
    result["transferredAnchors"] = recovered
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("registration", "formation", "comparison", "freeze", "forecast", "actions", "market", "ledger",
                 "primary", "prior_score", "prior_forecast", "prior_receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(compare(**vars(args)), indent=2, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
