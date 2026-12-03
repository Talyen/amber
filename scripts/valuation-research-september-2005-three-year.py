"""Score the frozen September 2005 operating forecasts at the September 2008 close."""

import argparse
from collections import Counter
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
SCORER = runpy.run_path(str(HERE / "valuation-research-broad-december-2021-score.py"))
RESEARCH, READ, HASH, CHECKED = (SCORER[key] for key in ("RESEARCH", "READ", "HASH", "CHECKED"))
REGISTRATION = RESEARCH / "fair-value-september-2005-three-year-registration.json"
RECEIPT = RESEARCH / "fair-value-september-2005-three-year-receipt.json"
STUDY = runpy.run_path(str(HERE / "valuation-research-september-2005.py"))
FUND = runpy.run_path(str(HERE / "valuation-research-september-2003-five-year.py"))
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))


def checked_json(path, digest):
    return json.loads(CHECKED(path, digest))


def unresolved_actions(row, ticker, start, end, market_dir, market):
    sources = market["sources"]
    issuer = row["issuerId"]
    observed_removals = STUDY["class_removals"](market_dir, sources, issuer, start, end)
    reviewed = market["reviewedForm25"].get(ticker, {})
    verify_notice = SCORER["INTERIM"]["verify_notice"]
    for accession in sorted(observed_removals):
        if accession not in reviewed:
            return "unreviewed-form-25"
        name = accession + ".txt"
        assert sources[name]["url"] == f"https://www.sec.gov/Archives/edgar/data/{int(issuer)}/{name}"
        verify_notice(market_dir / name, *reviewed[accession])
    if observed_removals:
        listing = market["continuedListing"][ticker]
        verify_notice(market_dir / listing["file"], *listing["terms"])

    distribution = market["noncashActions"].get(ticker)
    if distribution:
        verify_notice(market_dir / distribution["file"], *distribution["terms"])
        return "verified-noncash-distribution"


def verified_price(row, ticker, start, end, market_dir, market, funds, tolerance):
    action_issue = unresolved_actions(row, ticker, start, end, market_dir, market)
    if action_issue:
        return None, action_issue, {}
    sources = market["sources"]
    name = ticker + ".json"
    if name not in sources:
        return None, "original-daily-share-series-unavailable", {}
    key = FUND["FORMATION"]["name_key"](row["name"])
    aliases = FUND["ALIASES"].get(ticker, (key,))
    first, second = [next((table[label] for label in aliases if label in table), None) for table in funds]
    if first is None or first != second:
        return None, "two-terminal-fund-marks-unconfirmed", {}
    result, = READ(market_dir / name)["chart"]["result"]
    assert (result["meta"]["symbol"], result["meta"]["currency"]) == (ticker, "USD")
    return SCORER["FIVE"]["marked_price"](market_dir / name, start, end, row["price"], float(first), {}, tolerance)


def compare(rows, prices, index_ratio, rules, *, annual_price_hurdle=None):
    years = rules["horizon"]
    methods = rules["comparisonMethods"]
    actual = {row["securityId"]: {"formationClose": row["price"], "marketCap": row["weight"],
                                  "observed": {str(years): prices[row["securityId"]]}} for row in rows}
    summary = SCORER["BROAD"]["matched_metrics"](rows, actual, years, index_ratio, methods=methods,
                                                   annual_price_hurdle=annual_price_hurdle)
    outcomes = [row | {"forecasts": row["forecasts"][str(years)], "indexRatio": index_ratio,
                       "observed": prices[row["securityId"]]} for row in rows]
    paired = [row for row in outcomes if row["observed"] is not None]
    unresolved = [row for row in outcomes if row["observed"] is None]
    window = {"paired": paired, "unresolved": unresolved}
    bounds = {control: ENGINE["date_loss_bounds"](window, rules["primaryMethod"], control)["maePp"]
              for control in rules["controls"]}
    selection = rules["selection"]
    calls = ENGINE["capital_weighted_calls"]([outcomes], methods, years,
                                              selection["annualPriceHurdle"], selection["minimumDiscount"])
    return summary | {"leadMaeDifferenceBoundsPp": bounds, "capitalWeightedCalls": calls}


def score(forecast_file, market_dir, fund_dir, ledger, archived):
    rules = READ(REGISTRATION)
    registration = HASH(REGISTRATION.read_bytes())
    start, end = rules["formation"], rules["terminal"]
    if archived:
        assert READ(RECEIPT)["registrationSha256"] == registration
    else:
        SCORER["check_custody"](ledger, start, end)

    freeze = checked_json(RESEARCH / "fair-value-september-2005-freeze.json", rules["formationFreezeSha256"])
    assert freeze["objects"]["forecast.json"] == rules["formationForecastSha256"]
    forecast = checked_json(forecast_file, rules["formationForecastSha256"])
    assert (forecast["formation"], forecast["registrationSha256"]) == (start, freeze["registrationSha256"])
    market = checked_json(RESEARCH / "fair-value-september-2005-market.json", rules["marketRegistrationSha256"])
    for name, spec in market["sources"].items():
        assert Path(name).name == name
        if name not in market["funds"]:
            CHECKED(market_dir / name, spec["sha256"])
    prior = checked_json(RESEARCH / "fair-value-september-2003-five-year-scorecard.json", rules["priorFundScorecardSha256"])
    funds = []
    for name in rules["terminalFundReports"]:
        CHECKED(fund_dir / name, prior["sources"][name]["sha256"])
        funds.append(FUND["fund_marks"](fund_dir / name))
    assert len(funds) == 2
    index, _, _ = SCORER["FIVE"]["chart_splits"](market_dir / "^GSPC.json")
    assert min(index[start], index[end]) > 0
    index_ratio = index[end] / index[start]

    assert {row["issuerId"] for row in forecast["included"]} == market["symbols"].keys()
    rows, prices, cases = [], {}, []
    for row in forecast["included"]:
        ticker, sid = market["symbols"][row["issuerId"]], row["securityId"]
        terminal, status, proof = verified_price(row, ticker, start, end, market_dir, market, funds,
                                                rules["maximumFormationPriceDisagreementUsd"])
        cap = row["price"] * row["shareEvidence"]["current"]
        assert cap > 0
        rows.append(row | {"ticker": ticker, "approximateMarketCapUsd": cap})
        prices[sid] = terminal
        cases.append({"ticker": ticker, "securityId": sid, "approximateMarketCapUsd": cap,
                      "status": status, "observedPrice": terminal} | proof)

    scopes = {"allEligibleFundWeighted": compare(rows, prices, index_ratio, rules)}
    for scope, cap_rule in (("primary", "primaryMinimumApproximateMarketCapUsd"),
                            ("sensitivity", "sensitivityMinimumApproximateMarketCapUsd")):
        floor = rules[cap_rule]
        subset = [row | {"weight": row["approximateMarketCapUsd"]}
                  for row in rows if row["approximateMarketCapUsd"] >= floor]
        scopes[scope] = {"minimumApproximateMarketCapUsd": floor} | compare(subset, prices, index_ratio, rules)
    return {"registrationSha256": registration, "forecastSha256": rules["formationForecastSha256"],
            "formation": start, "terminal": end, "indexPriceRatio": index_ratio,
            "cases": cases, "statusCounts": dict(Counter(row["status"] for row in cases)), "comparisons": scopes}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("forecast", "market", "funds"):
        parser.add_argument(name, type=Path)
    custody = parser.add_mutually_exclusive_group(required=True)
    custody.add_argument("--ledger", type=Path)
    custody.add_argument("--archived", action="store_true")
    args = parser.parse_args()
    report = json.dumps(score(args.forecast, args.market, args.funds, args.ledger, args.archived),
                        indent=2, sort_keys=True, allow_nan=False) + "\n"
    if args.archived:
        assert HASH(report.encode()) == READ(RECEIPT)["scoreSha256"]
    print(report, end="")
