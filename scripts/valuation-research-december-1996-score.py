"""Compare the frozen December 1996 forecasts with verified December 2003 prices."""

import argparse
from datetime import date, datetime
from decimal import Decimal
import json
import math
from pathlib import Path
import re
import runpy
from zoneinfo import ZoneInfo

FORM = runpy.run_path(str(Path(__file__).with_name("valuation-research-december-1996-formation.py")))
CALLS = runpy.run_path(str(Path(__file__).with_name("valuation-research-undervaluation.py")))
INTERIM = runpy.run_path(str(Path(__file__).with_name("valuation-research-march-2020-interim-score.py")))
READ, HASH, RESEARCH, REGISTRATION = (FORM[k] for k in ("READ", "HASH", "RESEARCH", "REGISTRATION"))
RECEIPT = RESEARCH / "fair-value-december-1996-seven-year-freeze.json"
FUNDS = {"etrade-2003.txt": "https://www.sec.gov/Archives/edgar/data/1073005/000119312504031447/dncsr.txt",
         "vanguard-2003.txt": "https://www.sec.gov/Archives/edgar/data/36405/000093247104000399/indextrustncsr.txt"}
ALIASES = {"KO": ("cocacolaco", "thecocacolaco"), "MO": ("altriagroupinc", "altriagroupinc"),
           "PG": ("proctergambleco", "theproctergambleco"), "DIS": ("waltdisneyco", "thewaltdisneyco")}
WITHHOLD = {
    "ATT-OLD": ("att-distributions.html", ("AT&T Broadband", "Comcast"), "AT&T distributed its broadband business in a Comcast transaction."),
    "MRK": ("merck-medco.htm", ("Medco", "August 19, 2003"), "Merck distributed Medco stock."),
    "BMY": ("bmy-zimmer.htm", ("Zimmer Holdings", "August 6, 2001"), "Bristol-Myers Squibb distributed Zimmer stock."),
    "HPQ": ("hp-agilent.txt", ("Agilent", "June 2, 2000"), "Hewlett-Packard distributed Agilent stock."),
    "GTE": ("gte-close.txt", ("GTE", "1.22 shares"), "GTE holders received Verizon stock in the merger."),
}
ZONE = ZoneInfo("America/New_York")


def extract_funds(folder):
    etrade = (folder / "etrade-2003.txt").read_text(encoding="latin-1")
    etrade = etrade.split("E*TRADE S&P 500 INDEX FUND\nSchedule of Investments\nDecember 31, 2003", 1)[1]
    etrade = re.sub(r"(?m)(\d)[ \t]+\*[ \t]*$", r"\1", etrade.split("TOTAL COMMON STOCK (Cost:", 1)[0])
    vanguard = (folder / "vanguard-2003.txt").read_text(encoding="latin-1")
    assert re.search(r"Date of reporting period:.*December 31, 2003", vanguard)
    vanguard = vanguard.split("500 INDEX FUND                                   SHARES", 1)[1].split("TOTAL COMMON STOCKS (Cost", 1)[0]
    funds = [FORM["vanguard_positions"](text) for text in (etrade, vanguard)]
    assert len(funds[0]) > 350 and len(funds[1]) > 490
    return funds


def verified_price(row, folder, dates, funds, urls, wiki, *, aliases=ALIASES, withhold=WITHHOLD):
    start, end = dates
    ticker = row["ticker"]
    if ticker in withhold:
        file, tokens, reason = withhold[ticker]
        if file in urls:
            INTERIM["verify_notice"](folder / file, *tokens)
        return None, reason
    file = ticker + ".json"
    if file not in urls or ticker not in wiki:
        return None, "Original-class chart or archived split corroboration unavailable."
    name = FORM["LEGACY"]["name_key"](row["name"])
    original, check = [fund.get(key) for fund, key in zip(funds, aliases.get(ticker, (name, name)), strict=True)]
    if original is None or check is None:
        return None, "Original-class terminal price missing in one fund."
    nominal = (Decimal(original[1]) / original[0]).quantize(Decimal("0.01"))
    # The E*TRADE rows report whole dollars, with a display difference up to
    # one dollar. Vanguard reports nearest thousands. Both pin a unique cent.
    if (original[0] <= 200 or check[0] <= 100_000 or abs(nominal * original[0] - original[1]) > 1 or
            abs(nominal * check[0] - check[1] * 1000) > 500):
        return None, "Nominal marks conflict."
    chart, = READ(folder / file)["chart"]["result"]
    assert chart["meta"]["symbol"] == ticker and chart["meta"]["currency"] == "USD"
    def local_session(value):
        return datetime.fromtimestamp(value, ZONE).date().isoformat()
    chart_splits = sorted((local_session(e["date"]), e["numerator"] / e["denominator"])
                          for e in chart.get("events", {}).get("splits", {}).values()
                          if start < local_session(e["date"]) <= end)
    action_splits = [(day, values[3]) for day, values in sorted(wiki[ticker].items())
                     if start < day <= end and values[3] != 1]
    if len(chart_splits) != len(action_splits) or any(
        factor != other or abs((date.fromisoformat(session) - date.fromisoformat(archived)).days) > 3
        for (session, factor), (archived, other) in zip(chart_splits, action_splits)
    ):
        return None, "Share split chronology or ratio conflicts across sources."
    closes = dict(zip(map(local_session, chart["timestamp"]), chart["indicators"]["quote"][0]["close"], strict=True))
    if not closes.get(start) or not closes.get(end):
        return None, "Daily series omits one of the two sessions."
    factor = math.prod(v for _, v in chart_splits)
    terminal = float(nominal) * factor
    price_gap = abs(terminal * closes[start] / closes[end] - row["price"])
    # Both filed nominal marks and two split sources already agree. Use the
    # vendor ratio to disambiguate the class and retain a strict cent check.
    if price_gap > row["price"] * 0.0075:
        return None, "Daily price ratio conflicts with the filed prices and independently confirmed splits."
    return {"actual": terminal, "terminalNominal": float(nominal), "splitFactor": factor,
            "chartPriceGap": price_gap, "strictChartAgreement": price_gap <= 0.015}, None


def score(forecast_file, folder):
    freeze = READ(RECEIPT)
    rules = READ(REGISTRATION)
    assert freeze["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    assert freeze["objects"]["forecast.json"] == HASH(forecast_file.read_bytes())
    forecast = READ(forecast_file)
    dates = (rules["formation"], rules["terminal"])
    assert dates == (forecast["formation"], forecast["terminal"])
    urls = READ(folder / "urls.json")
    assert all(urls[k] == v for k, v in FUNDS.items())
    files = {name: {"url": url, "sha256": HASH((folder / name).read_bytes())} for name, url in sorted(urls.items())}
    wiki_file = folder / "wiki-actions.json"
    wiki = READ(wiki_file)
    funds = extract_funds(folder)
    eligible = forecast["eligible"]
    pairs, withheld, signals, actuals = [], [], {}, {}
    for row in eligible:
        result, reason = verified_price(row, folder, dates, funds, urls, wiki)
        estimate = row["forecasts"]["7"]
        actuals[row["ticker"]] = result["actual"] if result else None
        signal = row["signals"]
        statement = row["source"]["incomeStatement"]
        if signal is None and statement is not None:
            revenue = statement["values"]["revenue"][0]
            signal = {"revenueGrowth": math.log(revenue[0] / revenue[1])}
        signals[row["issuerId"]] = signal
        if result:
            errors = {m: 100 * (price - result["actual"]) / row["price"] for m, price in estimate.items()}
            pairs.append({"ticker": row["ticker"], "price": row["price"], "weight": row["weight"],
                          "forecasts": estimate, "errors": errors, **result})
        else:
            withheld.append({"ticker": row["ticker"], "weight": row["weight"], "reason": reason})
    summarize = FORM["OP"]["PRIOR"]["statistics_for"]
    methods = list(pairs[0]["errors"])
    strict = [r for r in pairs if r["strictChartAgreement"]]
    largest = max(pairs, key=lambda row: row["weight"])
    # For paired absolute losses the missing outcome can change a firm's
    # difference by at most the distance between its two estimates.
    bounds = {}
    total = sum(r["weight"] for r in eligible)
    for reference in ("fixed8", "fixed10"):
        delta = sum(r["weight"] * (abs(r["errors"]["upsideProtected"]) - abs(r["errors"][reference])) for r in pairs)
        radius = sum(r["weight"] * 100 * abs(r["forecasts"]["7"]["upsideProtected"] - r["forecasts"]["7"][reference]) / r["price"]
                     for r in eligible if actuals[r["ticker"]] is None)
        bounds[reference] = [(delta - radius) / total, (delta + radius) / total]
    return {"role": rules["role"], "forecastSha256": HASH(forecast_file.read_bytes()), "formation": dates[0], "terminal": dates[1],
            "eligible": len(eligible), "matched": len(pairs), "strictMatched": len(strict),
            "matchedWeightShare": sum(r["weight"] for r in pairs) / total, "metrics": summarize(pairs, methods),
            "strictChartMetrics": summarize(strict, methods), "largestMatchingCompany": largest["ticker"],
            "withoutLargest": summarize([r for r in pairs if r != largest], methods),
            "leadAbsoluteErrorDifferenceBoundsPp": bounds,
            "calls": CALLS["evaluate"](eligible, signals, actuals, 7, READ(CALLS["REGISTRATION"])),
            "paired": pairs, "withheld": withheld,
            "excluded": [{k: row[k] for k in ("ticker", "weight", "reason")} for row in forecast["excluded"]],
            "sources": files, "wikiActionExtractSha256": HASH(wiki_file.read_bytes()),
            "scope": "Older-era development evidence. Both nominal fund prices and archived split events agree. A vendor price-ratio discrepancy of up to 0.75% is admitted with those checks; the separate strict results require agreement within 1.5 cents of the original quote. The split archive ends April 2003, so later unmatched split events are withheld. Nominal price only, excluding known compulsory noncash distributions."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("forecast", type=Path)
    parser.add_argument("outcomes", type=Path)
    args = parser.parse_args()
    print(json.dumps(score(args.forecast, args.outcomes), indent=2))
