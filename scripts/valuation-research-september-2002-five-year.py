"""Apply the frozen September 2002 operating model at the five-year pre-crisis close."""
import argparse
import json
from collections import Counter
from datetime import date
from decimal import Decimal
from pathlib import Path
import re
import runpy

from lxml import html

HERE = Path(__file__).resolve().parent
PRIOR = runpy.run_path(str(HERE / "valuation-research-september-2002-three-year.py"))
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
READ, HASH, RESEARCH, CRISIS, DILUTED, STUDY = (PRIOR[key] for key in
    ("READ", "HASH", "RESEARCH", "CRISIS", "DILUTED", "STUDY"))
REGISTER = RESEARCH / "fair-value-september-2002-five-year-registration.json"
RECEIPT = RESEARCH / "fair-value-september-2002-five-year-receipt.json"
MARKET = RESEARCH / "fair-value-september-2002-five-year-market.json"


def mark_rows(positions, scale):
    result = {}
    for name, shares, value in positions:
        if shares <= 0 or value <= 0:
            continue
        ticker_name = re.sub(r"\s*\([a-z0-9,]+\)$", "", name.rstrip("* "), flags=re.I)
        key = STUDY["contemporaneous_key"](ticker_name)
        price = (Decimal(value * scale) / shares).quantize(Decimal("0.01"))
        if abs(price * shares - value * scale) <= Decimal(scale) / 2:
            result[key] = price if key not in result else None
    return result


def exit_marks(folder, rules):
    for name, pin in rules["funds"].items():
        CRISIS["checked"](folder, name, pin)
    report_date = date.fromisoformat(rules["fundReportDate"])
    lead = CRISIS["plain_spy"](folder / "spy-2007.txt", report_date.year)
    notice = READ(MARKET)
    assert notice["registrationSha256"] == HASH(REGISTER.read_bytes())
    vanguard = CRISIS["checked"](folder, "vanguard-2007.htm", notice["vanguard-2007.htm"])
    document = html.fromstring(vanguard.read_bytes())
    tables = document.xpath("//table[.//th[contains(normalize-space(.), 'Vanguard 500 Index Fund')]]")
    table, = tables
    assert report_date.strftime("%B %d, %Y") in " ".join(table.xpath(".//tr[1]")[0].text_content().split())
    stocks = []
    for line in table.xpath("./tr|./tbody/tr"):
        cells = [" ".join(cell.text_content().split()) for cell in line.xpath("./td|./th")]
        cells = [cell for cell in cells if cell not in ("", "$", "*")]
        if cells and cells[0].startswith("Total Common Stocks"):
            break
        if len(cells) == 3 and all(re.fullmatch(r"\$?[\d,]+", cell) for cell in cells[1:]):
            shares, value = (int(cell.replace(",", "").lstrip("$")) for cell in cells[1:])
            stocks.append((cells[0].strip("* "), shares, value))
    assert 485 <= len(stocks) <= 515, len(stocks)
    return [mark_rows(lead, 1), mark_rows(stocks, 1000)]


def evaluate(rows, observed, ratio, rules):
    base = PRIOR["PRECEDENT"]["compare"](rows, observed, ratio, rules)
    horizon = rules["horizon"]
    methods = rules["comparisonMethods"]
    sample = [row | {"name": row["ticker"], "forecasts": row["forecasts"][str(horizon)],
                     "observed": observed[row["securityId"]], "indexRatio": ratio} for row in rows]
    matched = [row for row in sample if row["observed"] is not None]
    largest = max(matched, key=lambda row: (row["weight"], row["securityId"]), default=None)
    trimmed = [row for row in matched if row is not largest]
    selection = rules["selection"]
    rank = READ(RESEARCH / "fair-value-shortlist-ranking-registration.json")
    return base | {"workingMaeDifferenceBoundsPp": base.pop("leadMaeDifferenceBoundsPp"),
                   "largestMatchedIssuer": largest["ticker"] if largest else None,
                   "withoutLargest": ENGINE["pool"]([ENGINE["losses"](trimmed, methods)], methods) if trimmed else {},
                   "sameSize": RANKING["compare"]({rules["formation"]: sample}, methods, horizon,
                       selection["annualPriceHurdle"], selection["minimumDiscount"], rank)}


def score(forecast_path, market, fund_dir, ledger, archived):
    rules = READ(REGISTER)
    start, end = rules["formation"], rules["terminal"]
    registration = HASH(REGISTER.read_bytes())
    forecast_digest = HASH(forecast_path.read_bytes())
    market_registration = HASH(MARKET.read_bytes())
    if archived:
        receipt = READ(RECEIPT)
        assert (receipt["registrationSha256"], receipt["marketRegistrationSha256"], receipt["forecastSha256"]) == (
            registration, market_registration, forecast_digest)
    else:
        PRIOR["PRECEDENT"]["SCORER"]["check_custody"](ledger, start, end)
    forecast = READ(forecast_path)
    assert (forecast["registrationSha256"], forecast["formation"]) == (registration, start)
    legacy = PRIOR["CHECKED_JSON"](CRISIS["REGISTER"], rules["originalFormationRegistrationSha256"])
    funds = exit_marks(fund_dir, rules)
    charts = PRIOR["CHECKED_JSON"](market / "charts/manifest.json", legacy["chartManifestSha256"])
    actions = PRIOR["CHECKED_JSON"](market / "actions/manifest.json", legacy["actionManifestSha256"])
    index = CRISIS["checked"](market / "charts", "^GSPC.json", charts["^GSPC"])
    closes, _ = DILUTED["INTERIM"]["CHART"]["chart_data"](index)
    assert max(day for day, price in closes.items() if price and day <= rules["fundReportDate"]) == end
    ratio = closes[end] / closes[start]
    observed, cases = {}, []
    rows = forecast["rows"]
    for row in rows:
        ticker, sid = row["ticker"], row["securityId"]
        terminal, status, details = PRIOR["price"](row, ticker, rules, legacy, funds, market, charts, actions)
        observed[sid] = terminal
        cases.append({"ticker": ticker, "securityId": sid, "status": status, "observedPrice": terminal,
                      "approximateMarketCapUsd": row["capitalizationProxy"]} | details)
    views = {"allEligibleFundWeighted": evaluate(rows, observed, ratio, rules)}
    for name, key in (("primary", "primaryMinimumApproximateMarketCapUsd"),
                      ("sensitivity", "sensitivityMinimumApproximateMarketCapUsd")):
        floor = rules[key]
        subset = [row | {"weight": row["capitalizationProxy"]} for row in rows if row["capitalizationProxy"] >= floor]
        views[name] = {"minimumApproximateMarketCapUsd": floor} | evaluate(subset, observed, ratio, rules)
    return {"registrationSha256": registration, "marketRegistrationSha256": market_registration,
            "forecastSha256": forecast_digest, "formation": start,
            "terminal": end, "indexPriceRatio": ratio, "cases": cases,
            "statusCounts": dict(Counter(case["status"] for case in cases)), "comparisons": views}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    freeze_args = commands.add_parser("freeze")
    freeze_args.add_argument("formation", type=Path)
    freeze_args.add_argument("legacy", type=Path)
    score_args = commands.add_parser("score")
    for name in ("forecast", "market", "funds"):
        score_args.add_argument(name, type=Path)
    custody = score_args.add_mutually_exclusive_group(required=True)
    custody.add_argument("--ledger", type=Path)
    custody.add_argument("--archived", action="store_true")
    args = parser.parse_args()
    result = PRIOR["freeze"](args.formation, args.legacy, REGISTER) if args.mode == "freeze" else score(
        args.forecast, args.market, args.funds, args.ledger, args.archived)
    raw = json.dumps(result, allow_nan=False, indent=2, sort_keys=True) + "\n"
    if args.mode == "score" and args.archived:
        assert HASH(raw.encode()) == READ(RECEIPT)["scoreSha256"]
    print(raw, end="")
