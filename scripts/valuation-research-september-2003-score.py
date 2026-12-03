"""Score the fixed September 2003 forecasts against nominal September 2010 prices."""

import argparse
import json
from pathlib import Path
import re
import runpy

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
FORMATION = runpy.run_path(str(ROOT / "scripts/valuation-research-september-2003-formation.py"))
INTERIM = runpy.run_path(str(ROOT / "scripts/valuation-research-march-2020-interim-score.py"))
READ, HASH = FORMATION["READ"], FORMATION["HASH"]

FUNDS = {
    "spy-2010.htm": "https://www.sec.gov/Archives/edgar/data/884394/000095012311007809/y04370e497.htm",
    "ivv-2010.htm": "https://www.sec.gov/Archives/edgar/data/1100663/000119312510277292/dncsrs.htm",
}
NOTICES = {
    "PG-split.txt": "https://www.sec.gov/Archives/edgar/data/80424/000008042404000059/mqud0304.txt",
    "MO-dist.htm": "https://www.sec.gov/Archives/edgar/data/764180/000119312509041005/d10k.htm",
    "VIA-B-dist.htm": "https://www.sec.gov/Archives/edgar/data/1339947/000095013606007896/file1.htm",
    "VZ-dist.htm": "https://www.sec.gov/Archives/edgar/data/732712/000119312511049476/d10k.htm",
    "MRK-merger.txt": "https://www.sec.gov/Archives/edgar/data/876661/000087666109000433/mrk.txt",
    "AMGN-split-history.htm": "https://www.sec.gov/Archives/edgar/data/318154/000119312509227756/ds8pos.htm",
    "INTC-split-history.htm": "https://www.intc.com/stock-info/stock-splits",
    "CSCO-split-history.htm": "https://newsroom.cisco.com/c/r/newsroom/en/us/a/y2000/m02/cisco-systems-reports-second-quarter-earnings-and-two-for-one-stock-split.html",
}
DISTRIBUTIONS = {
    "MO": ("MO-dist.htm", ("Philip Morris International", "March 28, 2008", "pro-rata"), "Altria distributed Kraft and Philip Morris shares."),
    "VIA-B": ("VIA-B-dist.htm", ("December 31, 2005", "CBS Corporation Class B", "0.5 of a share"), "Former Viacom became separately traded Viacom and CBS shares."),
    "VZ": ("VZ-dist.htm", ("July 2010", "spun off a subsidiary", "Frontier"), "Verizon distributed stock associated with its Frontier transaction."),
}
SPLITS = {"PG": [("2004-06-21", 2, "PG-split.txt", "two-for-one stock split", "June 18, 2004")]}
OTHER = {"MRK": ("MRK-merger.txt", "November 3, 2009", "converted for one share of (New)")}
SPLIT_HISTORIES = {
    "AMGN": ("AMGN-split-history.htm", "splits effected by the Company", "November 19, 1999", "November 6, 2009"),
    "INTC": ("INTC-split-history.htm", "historical stock splits", "07/30/00"),
    "CSCO": ("CSCO-split-history.htm", "February 8, 2000", "ninth time"),
}


def end_positions(path):
    document = path.read_text(encoding="latin-1")
    if path.name.startswith("spy"):
        start = r"<A name='Y04369111'><B>Schedule of Investments</B></A>"
        stop = r"Total Common Stocks"
    else:
        start = r"Schedule of Investments</FONT>.{0,640}?iShares S&amp;P 500 Index Fund"
        stop = r"TOTAL COMMON STOCKS"
    span = re.search(start, document, re.I | re.S)
    assert span, path
    body = re.split(stop, document[span.end():], maxsplit=1, flags=re.I)[0]
    assert re.search(r"September(?:&#160;|&nbsp;|\s)30, 2010", body[:4000]), (path, body[:300])
    entries = {}
    for row in FORMATION["ROW"].findall(body):
        cells = [c for c in map(FORMATION["clean"], FORMATION["CELL"].findall(row)) if c and c != "$"]
        if len(cells) == 3 and all(re.fullmatch(r"[\d,]+", v) for v in cells[1:]):
            # The fund schedules append asterisk or letter footnotes.
            name = re.sub(r"\s*\([a-z]\)$", "", cells[0], flags=re.I)
            key = FORMATION["name_key"](name)
            value = FORMATION["fund_price"](*(int(v.replace(",", "")) for v in cells[1:]))
            assert key not in entries or entries[key] == value
            entries[key] = value
    assert 465 <= len(entries) <= 505, (path, len(entries))
    return entries


def grade(forecast_file, outcome_dir, archive):
    freeze = READ(RESEARCH / "fair-value-september-2003-seven-year-freeze.json")
    assert HASH(forecast_file.read_bytes()) == freeze["objects"]["forecasts.json"]
    forecast = READ(forecast_file)
    formation = forecast["formation"]
    terminal = forecast["terminalSessions"]["7"]
    charts = READ(outcome_dir / "chart-urls.json")
    source_urls = {**FUNDS, **NOTICES, **charts}
    sources = {name: {"url": url, "sha256": HASH((outcome_dir / name).read_bytes())} for name, url in source_urls.items()}
    fund_positions = [end_positions(outcome_dir / name) for name in FUNDS]
    aliases = {
        "PG": ("theproctergambleco", "proctergambleco"),
        "KO": ("thecocacolaco", "cocacolaco"),
        "UPS": ("unitedparcelserviceincb", "unitedparcelserviceincclassb"),
    }
    timestamps = (formation, terminal)
    matched, withheld = [], []
    for row in forecast["included"]:
        admitted_by_filing = False
        ticker = row["ticker"]
        prices = row["forecasts"]["7"]
        weight = row["spyHoldingValue"]
        price = row["formationClose"]
        if ticker in DISTRIBUTIONS:
            file, text, reason = DISTRIBUTIONS[ticker]
            INTERIM["verify_notice"](outcome_dir / file, *text)
            actual = None
        elif ticker + ".json" not in charts:
            actual, reason = None, "Public daily series for the original Dell share class was unavailable."
        else:
            key = FORMATION["name_key"](row["name"])
            values = [fund.get(code) for fund, code in zip(fund_positions, aliases.get(ticker, (key, key)), strict=True)]
            funds = [{ticker: value} for value in values]
            actual, split, reason = INTERIM["original_share_price"]({**row, "securityId": ticker}, outcome_dir,
                                                                     *timestamps, funds, splits=SPLITS,
                                                                     distributions={}, other=OTHER)
            if actual is None and ticker in SPLIT_HISTORIES:
                # Both fund prices must still agree exactly. The filed split
                # evidence and near-identical chart ratios qualify share scale.
                actual, split, reason = INTERIM["original_share_price"](
                    {**row, "securityId": ticker}, outcome_dir, *timestamps, funds, splits=SPLITS,
                    distributions={}, other={**OTHER, ticker: SPLIT_HISTORIES[ticker]}, formation_close_tolerance=0.10)
                admitted_by_filing = actual is not None
        if actual is None:
            withheld.append({"ticker": ticker, "weight": weight, "reason": reason,
                             "differencesFromFixed10Pp": {k: 100 * abs(v - prices["fixed10"]) / price for k, v in prices.items()}})
            continue
        errors = {key: 100 * (value - actual) / price for key, value in prices.items()}
        matched.append({"ticker": ticker, "weight": weight, "formationClose": price, "actual": actual,
                        "splitFactor": split, "usedFilingWithSmallChartDiscrepancy": admitted_by_filing,
                        "forecasts": prices, "errors": errors})
    summary = INTERIM["SUMMARY"](matched)
    denominator = sum(row["spyHoldingValue"] for row in forecast["included"])
    weight = summary["spyHoldingValue"]
    bounds = {}
    for name, mae in summary["maePp"].items():
        delta = (mae - summary["maePp"]["fixed10"]) * weight
        max_unknown = sum(row["weight"] * row["differencesFromFixed10Pp"][name] for row in withheld)
        bounds[name] = [(delta - max_unknown) / denominator, (delta + max_unknown) / denominator]
    largest = max(matched, key=lambda row: row["weight"])
    without_largest = INTERIM["SUMMARY"]([row for row in matched if row["ticker"] != largest["ticker"]])
    strict = INTERIM["SUMMARY"]([row for row in matched if not row["usedFilingWithSmallChartDiscrepancy"]])
    total = denominator + sum(row["spyHoldingValue"] for row in forecast["excluded"])
    return {"role": "september-2003-seven-year-price-comparison", "formation": formation, "terminal": terminal,
            "forecastSha256": freeze["objects"]["forecasts.json"], "outcomeArchiveSha256": archive,
            "candidateIssuerCount": len(forecast["included"]) + len(forecast["excluded"]),
            "eligibleIssuers": len(forecast["included"]), "eligibleSpyHoldingValue": denominator,
            "candidateSpyHoldingValue": total, "matchedEligibleWeightShare": weight / denominator,
            "matchedCandidateWeightShare": weight / total, "matched": summary,
            "strictChartAgreement": strict,
            "chartPriceComparison": "Both fund prices must agree exactly. The strict chart-ratio check allows a 1.5-cent difference on the original formation share scale. Issuer stock split disclosures support using a 10-cent scale check for three additional cases. The strict scores exclude the additional cases.",
            "largestMatchedIssuer": largest["ticker"], "withoutLargestIssuer": without_largest,
            "differenceFromFixed10BoundsPp": bounds, "paired": matched, "withheld": withheld,
            "excluded": [{"ticker": row["ticker"], "reason": row["reason"], "weight": row["spyHoldingValue"]}
                         for row in forecast["excluded"]],
            "sources": sources, "scope": "Older-era development comparison of frozen models. No parameters were selected on this comparison."}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("forecasts", type=Path)
    cli.add_argument("outcome_directory", type=Path)
    cli.add_argument("outcome_archive_sha")
    a = cli.parse_args()
    print(json.dumps(grade(a.forecasts, a.outcome_directory, a.outcome_archive_sha), indent=2))
