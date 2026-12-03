"""Rebuild a frozen-model three-year comparison for the September 2002 recovery."""

import argparse
from collections import Counter
import json
import math
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
PRECEDENT = runpy.run_path(str(HERE / "valuation-research-september-2005-three-year.py"))
CRISIS = runpy.run_path(str(HERE / "valuation-research-crisis-seven-year.py"))
READ, HASH, RESEARCH = (CRISIS[k] for k in ("READ", "HASH", "RESEARCH"))
REGISTRATION = RESEARCH / "fair-value-september-2002-three-year-registration.json"
RECEIPT = RESEARCH / "fair-value-september-2002-three-year-receipt.json"
CHECKED_JSON = PRECEDENT["checked_json"]
CHECKED = PRECEDENT["CHECKED"]
DILUTED = CRISIS["DILUTED"]
STUDY = PRECEDENT["STUDY"]


def freeze(formation, legacy_file, registration=REGISTRATION):
    rules = READ(registration)
    legacy = CHECKED_JSON(legacy_file, rules["formationForecastSha256"])
    legacy_rules = CHECKED_JSON(CRISIS["REGISTER"], rules["originalFormationRegistrationSha256"])
    assert legacy["registrationSha256"] == rules["originalFormationRegistrationSha256"]
    assert legacy["formation"] == rules["formation"]
    config = CHECKED_JSON(RESEARCH / "fair-value-capped-transfer-registration.json", rules["modelRegistrationSha256"])
    supplements = CRISIS["filing_share_notes"](formation, legacy["roster"], legacy_rules["verifiedDilutedShareNotes"])
    book = {"formation": legacy["formation"], "included": legacy["roster"]}
    original = DILUTED["estimates"](book, formation, "2003", config["candidates"], supplemental_shares=supplements)
    assert json.loads(json.dumps(original)) == legacy["forecast"]
    forecasts = DILUTED["estimates"](book, formation, "2003", config["candidates"], horizon=rules["horizon"],
                                    supplemental_shares=supplements)
    assert {row["securityId"] for row in original["rows"]} == {row["securityId"] for row in forecasts["rows"]}
    return {"registrationSha256": HASH(registration.read_bytes()), "formation": rules["formation"],
            "rows": [row for row in forecasts["rows"] if row["positiveRevenueGrowth"]]}


def price(row, ticker, rules, legacy_rules, funds, market, charts, actions):
    if withheld := rules["withheldOriginalClasses"].get(ticker):
        return None, withheld, {}
    key = STUDY["contemporaneous_key"](row["name"])
    aliases = {key} | {STUDY["contemporaneous_key"](name) for name in CRISIS["ALIASES"].get(ticker, ())}
    prices = [{table[name] for name in aliases if table.get(name) is not None} for table in funds]
    if len(prices[0]) != 1 or prices[0] != prices[1]:
        return None, "two-terminal-fund-marks-unconfirmed", {}
    chart_source = charts.get(ticker, {})
    if "sha256" not in chart_source:
        return None, "daily-series-unavailable", {}
    start, end = rules["formation"], rules["terminal"]
    path = CRISIS["checked"](market / "charts", ticker + ".json", chart_source)
    chart, = READ(path)["chart"]["result"]
    assert (chart["meta"]["symbol"], chart["meta"]["currency"]) == (ticker, "USD")
    series, changes = DILUTED["INTERIM"]["CHART"]["chart_data"](path)
    splits = {day: ratio for day, ratio in CRISIS["in_window_splits"](path).items() if start < day <= end}
    notice = actions.get(ticker)
    corroborated = {}
    if notice:
        raw = CRISIS["checked"](market / "actions", notice["file"], notice).read_text(encoding="latin-1")
        assert all(token.casefold() in CRISIS["OLD"]["clean"](raw).casefold() for token in notice["tokens"]), ticker
        corroborated = {day: ratio for day, ratio in notice["splits"].items() if start < day <= end}
    if splits != corroborated or {day for day in changes if start < day <= end} != splits.keys():
        return None, "unverified-original-share-change", {}
    if not series.get(start) or not series.get(end):
        return None, "missing-registered-session", {}
    fund_close = float(next(iter(prices[0])))
    terminal = fund_close * math.prod(splits.values())
    implied = row["price"] * series[end] / series[start]
    proof = {"fundClose": fund_close, "confirmedSplits": splits, "chartImpliedTerminal": implied}
    if abs(implied / terminal - 1) > legacy_rules["maxPriceRatioDiscrepancy"]:
        return None, "daily-ratio-conflicts-with-fund-marks", proof
    return terminal, "priced", proof


def score(forecast_file, forecast_digest, market, fund_dir, ledger, archived):
    rules = READ(REGISTRATION)
    registration = HASH(REGISTRATION.read_bytes())
    start, end = rules["formation"], rules["terminal"]
    if archived:
        receipt = READ(RECEIPT)
        assert receipt["registrationSha256"] == registration and receipt["forecastSha256"] == forecast_digest
    else:
        PRECEDENT["SCORER"]["check_custody"](ledger, start, end)
    forecast = CHECKED_JSON(forecast_file, forecast_digest)
    assert (forecast["registrationSha256"], forecast["formation"]) == (registration, start)
    legacy_rules = CHECKED_JSON(CRISIS["REGISTER"], rules["originalFormationRegistrationSha256"])
    fund_pins = CHECKED_JSON(STUDY["REGISTER"], rules["terminalFundRegistrationSha256"])["formationFiles"]
    funds = []
    for name, header, scale in (("spy-2005.htm", "SPDR Trust Series 1Schedule of Investments", 1),
                                ("vanguard-2005.htm", "Vanguard 500 Index Fund Schedule of Investments", 1000)):
        raw = CHECKED(fund_dir / name, fund_pins[name]["sha256"])
        marks = STUDY["holdings"](raw, header, "September 30, 2005", scale)
        funds.append(STUDY["unique_marks"](marks))
    charts = CHECKED_JSON(market / "charts/manifest.json", legacy_rules["chartManifestSha256"])
    actions = CHECKED_JSON(market / "actions/manifest.json", legacy_rules["actionManifestSha256"])
    index_path = CRISIS["checked"](market / "charts", "^GSPC.json", charts["^GSPC"])
    index, _ = DILUTED["INTERIM"]["CHART"]["chart_data"](index_path)
    assert min(index[start], index[end]) > 0
    ratio = index[end] / index[start]
    observed, cases = {}, []
    rows = forecast["rows"]
    for row in rows:
        ticker, sid = row["ticker"], row["securityId"]
        terminal, basis, details = price(row, ticker, rules, legacy_rules, funds, market, charts, actions)
        observed[sid] = terminal
        cases.append({"ticker": ticker, "securityId": sid, "status": basis, "observedPrice": terminal,
                      "approximateMarketCapUsd": row["capitalizationProxy"]} | details)

    compare = PRECEDENT["compare"]
    scopes = {"allEligibleFundWeighted": compare(rows, observed, ratio, rules)}
    for scope, cap_rule in (("primary", "primaryMinimumApproximateMarketCapUsd"),
                            ("sensitivity", "sensitivityMinimumApproximateMarketCapUsd")):
        floor = rules[cap_rule]
        subset = [row | {"weight": row["capitalizationProxy"]} for row in rows if row["capitalizationProxy"] >= floor]
        scopes[scope] = {"minimumApproximateMarketCapUsd": floor} | compare(subset, observed, ratio, rules)
    return {"registrationSha256": registration, "forecastSha256": forecast_digest, "formation": start,
            "terminal": end, "indexPriceRatio": ratio, "cases": cases,
            "statusCounts": dict(Counter(row["status"] for row in cases)), "comparisons": scopes}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    formation = modes.add_parser("freeze")
    formation.add_argument("formation", type=Path)
    formation.add_argument("legacy", type=Path)
    outcome = modes.add_parser("score")
    outcome.add_argument("forecast", type=Path)
    outcome.add_argument("forecast_sha256")
    outcome.add_argument("market", type=Path)
    outcome.add_argument("funds", type=Path)
    guard = outcome.add_mutually_exclusive_group(required=True)
    guard.add_argument("--ledger", type=Path)
    guard.add_argument("--archived", action="store_true")
    args = parser.parse_args()
    result = freeze(args.formation, args.legacy) if args.mode == "freeze" else score(
        args.forecast, args.forecast_sha256, args.market, args.funds, args.ledger, args.archived)
    report = json.dumps(result, indent=2, sort_keys=True, allow_nan=False) + "\n"
    if args.mode == "score" and args.archived:
        assert HASH(report.encode()) == READ(RECEIPT)["scoreSha256"]
    print(report, end="")
