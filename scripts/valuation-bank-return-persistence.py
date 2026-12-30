"""Measure how much of a bank's ROTCE spread survives five years, using SEC XBRL frames."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import gzip
import json
from pathlib import Path
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ANCHOR, CEILING = 0.11, 0.25
YEARS = range(2009, 2026)
PREFERRED = ("PreferredStockValue", "PreferredStockValueOutstanding", "PreferredStockIncludingAdditionalPaidInCapitalNetOfDiscount")
INTANGIBLES = ("IntangibleAssetsNetExcludingGoodwill", "FiniteLivedIntangibleAssetsNet")
BALANCES = ("Deposits", "Assets", "StockholdersEquity", "Goodwill", *PREFERRED, *INTANGIBLES)
INCOME = ("NetIncomeLossAvailableToCommonStockholdersBasic", "NetIncomeLoss")


def frame(cache, tag, period):
    """Read one tag for every filer, keeping the SEC response for replay."""
    path = cache / f"{tag}-{period}.json.gz"
    if not path.exists():
        url = f"https://data.sec.gov/api/xbrl/frames/us-gaap/{tag}/USD/{period}.json"
        try:
            with urlopen(Request(url, headers={"User-Agent": "valuation-research-client", "Accept-Encoding": "gzip"}), timeout=60) as response:
                raw = response.read()
        except HTTPError as error:
            if error.code != 404:
                raise
            raw = b'{"data": []}'
        path.write_bytes(raw if raw[:2] == b"\x1f\x8b" else gzip.compress(raw, mtime=0))
        time.sleep(0.5)
    return {row["cik"]: row["val"] for row in json.loads(gzip.decompress(path.read_bytes()))["data"]}


def first(tables, tags, cik):
    return next((tables[tag][cik] for tag in tags if cik in tables[tag]), None)


def bank_years(cache):
    """Return tangible common equity, assets, deposits and common income by filer and year."""
    requests = [(tag, f"CY{year}Q4I") for tag in BALANCES for year in YEARS] + [(tag, f"CY{year}") for tag in INCOME for year in YEARS]
    with ThreadPoolExecutor(3) as pool:
        frames = dict(zip(requests, pool.map(lambda item: frame(cache, *item), requests), strict=True))
    result = {}
    for year in YEARS:
        balance = {tag: frames[tag, f"CY{year}Q4I"] for tag in BALANCES}
        income = {tag: frames[tag, f"CY{year}"] for tag in INCOME}
        for cik, deposits in balance["Deposits"].items():
            assets, equity = balance["Assets"].get(cik), balance["StockholdersEquity"].get(cik)
            if not assets or equity is None or deposits < assets / 2:
                continue
            tangible = equity - (first(balance, PREFERRED, cik) or 0) - balance["Goodwill"].get(cik, 0) - (first(balance, INTANGIBLES, cik) or 0)
            if tangible >= assets * 0.02:
                result[cik, year] = {"assets": assets, "tangible": tangible, "income": first(income, INCOME, cik)}
    return result


def rotce(rows, cik, year):
    current, prior = rows.get((cik, year)), rows.get((cik, year - 1))
    if not current or not prior or current["income"] is None:
        return None
    return current["income"] / ((current["tangible"] + prior["tangible"]) / 2)


def observations(rows, years, minimum_assets=10e9, below_assets=float("inf")):
    found = []
    for cik, year in sorted(rows):
        if year not in years or not minimum_assets <= rows[cik, year]["assets"] < below_assets:
            continue
        history = [rotce(rows, cik, year - back) for back in range(3)]
        outcome = rotce(rows, cik, year + 5)
        if None not in history and outcome is not None:
            found.append({"cik": cik, "year": year, "start": min(CEILING, max(0, sum(history) / 3)), "outcome": outcome})
    return found


def persistence(sample):
    spread = [(row["start"] - ANCHOR, row["outcome"] - ANCHOR) for row in sample]
    return sum(x * y for x, y in spread) / sum(x * x for x, _ in spread)


def error(sample, rate):
    return sum(abs(ANCHOR + rate * (row["start"] - ANCHOR) - row["outcome"]) for row in sample) / len(sample)


def study(cache):
    rows = bank_years(cache)
    fit, holdout = observations(rows, range(2012, 2015)), observations(rows, range(2015, 2020))
    raw = persistence(fit)
    rate = round(min(1, max(0, raw)) / 0.05) * 0.05
    return {"estimate": {"observations": len(fit), "banks": len({row["cik"] for row in fit}), "leastSquares": raw, "persistence": round(rate, 2)},
            "holdout": {"observations": len(holdout), "banks": len({row["cik"] for row in holdout}), "leastSquares": persistence(holdout),
                        "publishedMae": error(holdout, 0), "revisedMae": error(holdout, rate),
                        "byYear": {year: {"observations": len(group), "publishedMae": error(group, 0), "revisedMae": error(group, rate)}
                                   for year in range(2015, 2020) if (group := [row for row in holdout if row["year"] == year])},
                        "meanStart": sum(row["start"] for row in holdout) / len(holdout),
                        "meanOutcome": sum(row["outcome"] for row in holdout) / len(holdout)}}


def rounded(rate):
    return round(round(min(1, max(0, rate)) / 0.05) * 0.05, 2)


def compare(sample, published, revised):
    return {"observations": len(sample), "banks": len({row["cik"] for row in sample}), "leastSquares": persistence(sample),
            "publishedMae": error(sample, published), "revisedMae": error(sample, revised)}


def pooled_study(cache, published=0.35):
    """Fit every formation year with a known outcome by 2024, then check a new year and smaller banks."""
    rows = bank_years(cache)
    fit = observations(rows, range(2012, 2020))
    rate = rounded(persistence(fit))
    new_year = observations(rows, [2020])
    smaller = observations(rows, range(2012, 2021), 2e9, 10e9)
    formed = lambda year: [cik for cik, item in rows if item == year and rows[cik, year]["assets"] >= 10e9
                           and None not in [rotce(rows, cik, year - back) for back in range(3)]]
    return {"estimate": {**compare(fit, published, rate), "persistence": rate},
            "newYear": compare(new_year, published, rate),
            "newBanks": {**compare(smaller, published, rate),
                         "byYear": {year: compare(group, published, rate) for year in range(2012, 2021)
                                    if (group := [row for row in smaller if row["year"] == year])}},
            "withoutOutcome": {year: {"formed": len(formed(year)), "missing": sum(rotce(rows, cik, year + 5) is None for cik in formed(year))}
                               for year in range(2012, 2021)}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path, help="Directory for saved SEC responses")
    parser.add_argument("--pooled", action="store_true", help="Run the December 30 pooled test instead of the original study")
    arguments = parser.parse_args()
    arguments.cache.mkdir(parents=True, exist_ok=True)
    print(json.dumps((pooled_study if arguments.pooled else study)(arguments.cache), indent=2))
