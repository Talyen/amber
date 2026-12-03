"""Replay the current five-year models on the original December 2000 formation."""

import argparse
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy

from lxml import html

HERE = Path(__file__).resolve().parent
SHARES = runpy.run_path(str(HERE / "valuation-research-seven-year-diluted-shares.py"))
OLD = runpy.run_path(str(HERE / "valuation-research-december-2000-seven-year.py"))
FIVE = runpy.run_path(str(HERE / "valuation-research-broad-five-year.py"))
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
READ, HASH, RESEARCH = (OLD[key] for key in ("READ", "HASH", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-december-2000-five-year-registration.json"
RECEIPT = RESEARCH / "fair-value-december-2000-five-year-receipt.json"
NAME = OLD["LEGACY"]["name_key"]


def pinned(path, digest):
    return SHARES["pinned"](path, digest)


def plan():
    rules = READ(REGISTER)
    return rules, {key: json.loads(pinned(RESEARCH / key, digest)) for key, digest in rules["inputs"].items()}


def freeze(source):
    rules, inputs = plan()
    prior = inputs["fair-value-seven-year-diluted-shares-registration.json"]
    book = json.loads(pinned(source / "forecast.json", prior["formationObjects"]["2000"]["forecast"]))
    assert book["formation"] == rules["formation"]
    caps = inputs["fair-value-capped-transfer-registration.json"]["candidates"]
    result = SHARES["estimates"](book, source, "2000", caps, horizon=rules["horizon"])
    return result | {"registrationSha256": HASH(REGISTER.read_bytes()), "terminal": rules["terminal"]}


def name_key(name):
    return re.sub(r"(inc|corp|co|ltd)$", "", OLD["not_mixed"](NAME(name)))


def holdings(raw, spec, date):
    heading = "(?:&amp;|&)".join(re.escape(part) for part in spec["heading"].split("&"))
    text = raw.decode("latin-1")
    marker = re.search(heading + r"(?=\s*(?:<BR>|</I>))", text, re.I)
    assert marker is not None
    body = text[marker.end():]
    stop = re.search(r"Total Common Stocks", body, re.I)
    assert stop is not None
    segment = html.fromstring(body[:stop.start()])
    title = " ".join(segment.text_content().split())[:1500]
    assert date in title
    marks = {}
    for line in segment.xpath(".//tr"):
        cells = [" ".join(cell.text_content().split()) for cell in line.xpath("./td|./th")]
        cells = [value for value in cells if value not in {"", "$", "*", "^"}]
        if len(cells) != 3 or not all(re.fullmatch(r"\$?[\d,]+", value) for value in cells[1:]):
            continue
        shares, value = [int(item.replace("$", "").replace(",", "")) for item in cells[1:]]
        if shares <= 0 or value <= 0:
            continue
        name = name_key(re.sub(r"\s*\([a-z0-9,]+\)$", "", cells[0].strip("*^ ")))
        quote = (Decimal(value * spec["valueScale"]) / shares).quantize(Decimal("0.01"))
        if abs(quote * shares - value * spec["valueScale"]) > max(1, spec["valueScale"] / 2):
            continue
        marks[name] = quote if name not in marks else None
    assert 440 <= len(marks) <= 515, (spec["heading"], len(marks))
    return marks


def original_split(notices, manifest, ticker):
    if ticker not in OLD["SPLIT_NOTICES"]:
        return {}
    session, named, url = OLD["SPLIT_NOTICES"][ticker]
    file = ticker + "-split.htm"
    pin = manifest[file]
    assert pin["url"] == url
    text = OLD["LEGACY"]["clean"](pinned(notices / file, pin["sha256"]).decode("latin-1")).casefold()
    assert named.casefold() in text and re.search(r"two-for-one|2-for-1", text)
    return {session: 2}


def observed_price(row, markets, marks, prior_sources, rules):
    ticker = row["ticker"]
    if ticker in OLD["NONCASH_OR_SUCCESSOR"]:
        return None, "previously-withheld-original-class", {}
    symbol = name_key(row["nameKey"])
    one, two = (fund.get(symbol) for fund in marks)
    if one is None or two is None or one != two:
        return None, "missing-or-conflicting-terminal-fund-mark", {}
    name = ticker + ".json"
    if name not in prior_sources:
        return None, "unverified-daily-history", {"fundClose": float(one)}
    path = markets / name
    pinned(path, prior_sources[name]["sha256"])
    start, end = rules["formation"], rules["terminal"]
    splits = {day: ratio for day, ratio in original_split(markets, prior_sources, ticker).items() if start < day <= end}
    assert row["price"] > 0
    # The legacy price screen allowed a relative formation-price discrepancy.
    return FIVE["marked_price"](path, start, end, row["price"], float(one), splits, row["price"] * 0.005)


def score(forecast, markets, index, prior_outcome, ledger):
    rules, inputs = plan()
    receipt = READ(RECEIPT)
    book = json.loads(pinned(forecast, receipt["objects"]["forecasts.json"]))
    assert book["registrationSha256"] == HASH(REGISTER.read_bytes()) == receipt["registrationSha256"]
    start, end = rules["formation"], rules["terminal"]
    assert (book["formation"], book["terminal"]) == (start, end)
    if ledger:
        guard = runpy.run_path(str(HERE / "valuation-research-broad-december-2021-score.py"))["check_custody"]
        guard(ledger, start, end)
    elif "score.json" not in receipt["objects"]:
        raise ValueError("An authoritative custody check is required before the first score.")
    marks = [holdings(pinned(markets / file, spec["sha256"]), spec, rules["fundReportDate"])
             for file, spec in rules["funds"].items()]
    prior = inputs["fair-value-seven-year-diluted-shares-registration.json"]
    pinned(index, prior["indexSha256"])
    closes, _ = SHARES["INTERIM"]["CHART"]["chart_data"](index)
    ratio = closes[end] / closes[start]
    previous = prior["formationObjects"]["2000"]
    recorded = json.loads(pinned(prior_outcome, previous["outcome"]))
    assert recorded["formation"] == start and recorded["forecastSha256"] == previous["forecast"]
    prior_sources = recorded["sources"]
    ref = inputs["fair-value-undervaluation-registration.json"]
    rank = inputs["fair-value-shortlist-ranking-registration.json"]
    methods, h = rules["methods"], rules["horizon"]
    rate, discount = ref["benchmarkRates"][0], ref["minimumDiscount"]
    examined = []
    for row in book["rows"]:
        if not row["positiveRevenueGrowth"]:
            continue
        price, status, proof = observed_price(row, markets, marks, prior_sources, rules)
        examined.append({key: row[key] for key in ("issuerId", "ticker", "price", "weight", "capitalizationProxy")} |
                        {"name": row["ticker"], "forecasts": row["forecasts"][str(h)], "observed": price,
                         "indexRatio": ratio, "status": status, "priceEvidence": proof})
    primary = [row | {"weight": row["capitalizationProxy"]} for row in examined
               if row["capitalizationProxy"] >= rules["primaryCapitalizationUsd"]]
    views = {"largeCompanyCapitalizationWeights": primary, "allComparableFundHoldingWeights": examined}
    results = {name: {"priceAndCalls": STYLE["report_methods"]({start: rows}, methods, rate, discount, h),
                      "sameSize": RANKING["compare"]({start: rows}, methods, h, rate, discount, rank)}
               for name, rows in views.items() if any(row["observed"] is not None for row in rows)}
    return {"registrationSha256": book["registrationSha256"], "forecastSha256": receipt["objects"]["forecasts.json"],
            "formation": start, "terminal": end, "indexRatio": ratio, "results": results, "rows": examined}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    prepare = modes.add_parser("freeze")
    prepare.add_argument("source", type=Path)
    evaluate = modes.add_parser("score")
    for argument in ("forecast", "markets", "index", "prior_outcome"):
        evaluate.add_argument(argument, type=Path)
    evaluate.add_argument("--ledger", type=Path)
    args = parser.parse_args()
    result = freeze(args.source) if args.mode == "freeze" else score(
        args.forecast, args.markets, args.index, args.prior_outcome, args.ledger)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
