"""Score the frozen September 2022 to September 2025 trial using existing price checks."""

import argparse
from collections import Counter
from datetime import datetime, timezone
import gzip
import json
from pathlib import Path
import runpy

SCRIPTS = Path(__file__).resolve().parent
SCORE = runpy.run_path(str(SCRIPTS / "valuation-research-broad-december-2021-score.py"))
READ, HASH, CHECKED = (SCORE[k] for k in ("READ", "HASH", "CHECKED"))
FIVE, BROAD = SCORE["FIVE"], SCORE["BROAD"]


def score(registration_path, score_registration_path, freeze_path, forecast_path, actions_path, market, ledger,
          *, price_fn=None):
    registration = READ(registration_path)
    score_registration = READ(score_registration_path)
    freeze = READ(freeze_path)
    registration_sha = HASH(registration_path.read_bytes())
    assert freeze["registrationSha256"] == registration_sha
    for name, expected in score_registration["modelFiles"].items():
        CHECKED(SCORE["RESEARCH"] / name, expected)
    forecast = json.loads(CHECKED(forecast_path, freeze["objects"]["forecast.json"]))
    start, end = registration["formation"], registration["terminal"]
    assert forecast["registrationSha256"] == registration_sha and forecast["formation"] == start
    assert forecast["terminal"] == end
    assert (score_registration["formation"], score_registration["terminal"], score_registration["horizonYears"]) == (start, end, 3)
    close = datetime.fromisoformat(end + "T16:00:00").replace(tzinfo=FIVE["ZONE"])
    assert datetime.now(timezone.utc) > close, "Outcome session has not closed."
    SCORE["check_custody"](ledger, start, end)
    rules = READ(SCORE["PRICE_RULES"])
    actions = json.loads(gzip.decompress(CHECKED(actions_path, rules["actionHistorySha256"])))
    action_by_security = {row["securityId"]: row for row in actions["rows"]}
    assert len(action_by_security) == len(actions["rows"])
    picked = SCORE["eligible_rows"](forecast, registration)
    assert len({row["securityId"] for row in picked}) == len(picked)
    manifest_path = market / "source-manifest.json"
    manifest = READ(manifest_path)
    capture = manifest["capture"]
    assert capture["complete"] and capture["formation"] == start and capture["terminal"] == end
    assert capture["formationRegistrationSha256"] == registration_sha and capture["horizon"] == 3
    assert capture["comparisonRegistrationSha256"] == HASH(score_registration_path.read_bytes())
    assert capture["forecastSha256"] == freeze["objects"]["forecast.json"]
    assert capture["actionHistorySha256"] == rules["actionHistorySha256"]
    symbols, sources = manifest["symbols"], manifest["sources"]
    assert symbols.keys() <= {r["securityId"] for r in picked}
    assert len(set(symbols.values())) == len(symbols)
    spec = READ(SCORE["RESEARCH"] / "fair-value-additional-five-year-registration.json")["starts"]["2020-09-30"]
    assert spec["terminal"] == end
    funds = SCORE["price_sources"](market, sources, end, spec["funds"])
    assert sources["sp500.csv"]["url"] == SCORE["FRED_URL"]
    CHECKED(market / "sp500.csv", sources["sp500.csv"]["sha256"])
    index = BROAD["V"]["market_closes"](market / "sp500.csv")
    ratio = index[end] / index[start]
    assert ratio > 0
    leads, delistings, splits, action_evidence = SCORE["extension_actions"](
        market, manifest, picked, symbols, end, rules["actionArchiveThrough"], rules)
    rows, observed, cases = [], {}, []
    for row in picked:
        sid = row["securityId"]
        ticker = symbols.get(sid)
        rows.append(row | {"ticker": ticker or sid})
        status = SCORE["check_chart"](market, sources, ticker)
        if status is None:
            value, status, evidence = (price_fn or FIVE["price"])(
                row | {"ticker": ticker}, start, end, rules, market, funds, action_by_security,
                {ticker: sources[ticker + ".json"]}, leads, delistings, splits)
        else:
            value, evidence = None, {}
        observed[sid] = {"formationClose": row["price"], "marketCap": row["weight"], "observed": {"3": value}}
        cases.append({"securityId": sid, "ticker": ticker, "issuerName": row["name"], "healthy": row["eligible"],
                      "status": status, "observedPrice": value} | evidence)
    methods = tuple(score_registration["methods"])
    comparisons = {}
    shortlist = runpy.run_path(str(SCRIPTS / "valuation-research-shortlist-ranking.py"))
    reference = READ(BROAD["V"]["CALLS"]["REGISTRATION"])
    for cut in (score_registration["sensitivityCapUsd"], score_registration["primaryCapUsd"]):
        active = [row for row in rows if row["weight"] >= cut]
        comparisons[str(cut)] = {
            label: BROAD["matched_metrics"](group, observed, 3, ratio, methods=methods)
            for label, group in (("beforeHealthScreen", active),
                                 ("healthy", [row for row in active if row["eligible"]]))
        }
        healthy = [row for row in active if row["eligible"] and
                   all(row["forecasts"]["3"].get(method) is not None for method in methods)]
        ranking_rows = [{"name": row["ticker"], "issuerId": row["issuerId"], "weight": row["weight"],
                         "price": row["price"], "forecasts": row["forecasts"]["3"], "indexRatio": ratio,
                         "observed": observed[row["securityId"]]["observed"]["3"]} for row in healthy]
        comparisons[str(cut)]["sameSizeShortlist"] = shortlist["compare"](
            {start: ranking_rows}, methods, 3, reference["benchmarkRates"][0], reference["minimumDiscount"],
            {"referenceMethod": score_registration["primaryMethod"], "sizeControl": "marketCapitalization"},
            include_size_bounds=True)
    return {"role": "lagged-roster-retrospective-development-comparison", "formation": start, "terminal": end,
            "horizon": 3, "formationRegistrationSha256": registration_sha,
            "scoreRegistrationSha256": HASH(score_registration_path.read_bytes()),
            "forecastSha256": freeze["objects"]["forecast.json"],
            "marketInputManifestSha256": HASH(manifest_path.read_bytes()),
            "actionHistorySha256": rules["actionHistorySha256"], "marketRatio": ratio,
            "statusCounts": dict(Counter(case["status"] for case in cases)),
            "comparisons": comparisons, "cases": cases, "tail": action_evidence}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("registration", "score_registration", "freeze", "forecast", "actions", "market", "ledger"):
        cli.add_argument(name, type=Path)
    args = cli.parse_args()
    print(json.dumps(score(args.registration, args.score_registration, args.freeze, args.forecast, args.actions, args.market, args.ledger),
                     indent=2, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
