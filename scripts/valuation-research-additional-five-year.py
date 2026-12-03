"""Score the existing September 2020 and March 2021 valuations after five years."""

import argparse
import hashlib
import json
import math
import runpy
import statistics
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-additional-five-year-registration.json"
INTERIM = runpy.run_path(str(ROOT / "scripts/valuation-research-march-2020-interim-score.py"))
SPLITS = {
    "AMZN": [("2022-06-06", 20, "AMZN-2022.htm", "20-for-1", "June 6, 2022")],
    "WMT": [("2024-02-26", 3, "WMT-2024.htm", "3-for-1 forward split", "February 26, 2024")],
    "AVGO": [("2024-07-15", 10, "AVGO-2024.htm", "Ten-for-one forward stock split", "July 15, 2024")],
    "TSLA": [("2022-08-25", 3, "TSLA-2022.htm", "three-for-one split", "August 25, 2022")],
    "NFLX": [("2025-11-17", 10, "NFLX-2025.htm", "ten-for-one forward stock split", "November 17, 2025")],
}
DISTRIBUTIONS = {
    "DHR": ("DHR-2023.htm", "Veralto", "September 30, 2023"),
    "MMM": ("MMM-2024.htm", "Solventum", "April 1, 2024"),
}
METHODS = {
    "fixed8": "fixed8",
    "fixed10": "fixed10",
    "pricedGrowth": "growthHurdle",
    "sameGrowthWithoutValuation": "sameGrowthWithoutValuation",
    "revenueOnly": "revenueExpansion",
    "revenueAndMargins": "earningsExpansion",
}


def read(path):
    return json.loads(path.read_text())


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def one_window(formation, window, original, frozen, market):
    terminal = window["terminal"]
    funds = [INTERIM["FUND_MARKS"](market / name, terminal, t["cik"]) for name, t in window["funds"].items()]
    by_issuer = {r["issuerId"]: r for r in frozen["rows"]}
    assert len(original["roster"]) == len(by_issuer) == len(frozen["rows"])
    paired, withheld, changed = [], [], []
    for row in original["roster"]:
        price = row["formationClose"]
        weight = row["marketCap"]
        covered = by_issuer[row["issuerId"]]
        assert row["ticker"] == covered["ticker"] and price == covered["price"]
        forecasts = {key: covered["forecasts"][method]["5"] for key, method in METHODS.items()}
        actual, split, reason = INTERIM["original_share_price"](row, market, formation, terminal, funds,
                                                               splits=SPLITS, distributions=DISTRIBUTIONS, other={})
        if actual is None:
            withheld.append({"ticker": row["ticker"], "weight": weight, "reason": reason,
                             "differencesFromFixed10Pp": {k: 100 * abs(p - forecasts["fixed10"]) / price for k, p in forecasts.items()}})
            continue
        errors = {method: 100 * (prediction - actual) / price for method, prediction in forecasts.items()}
        paired.append({"ticker": row["ticker"], "weight": weight, "actual": actual, "shareFactor": split, "errors": errors})
        if any(forecasts[k] != forecasts["fixed10"] for k in ("pricedGrowth", "revenueOnly", "revenueAndMargins")):
            changed.append({"ticker": row["ticker"], "formationClose": price, "actual": actual, "forecasts": forecasts})
    assert len(paired) + len(withheld) == len(original["roster"])
    sample = INTERIM["SUMMARY"](paired)
    observed_weight = sum(row["weight"] for row in paired)
    full_weight = observed_weight + sum(row["weight"] for row in withheld)
    sample["marketCap"] = sample.pop("spyHoldingValue")
    biggest = max(paired, key=lambda row: row["weight"])["ticker"]
    ex_largest = INTERIM["SUMMARY"]([row for row in paired if row["ticker"] != biggest])
    ex_largest["marketCap"] = ex_largest.pop("spyHoldingValue")
    bounds = {}
    for method in METHODS.keys() - {"fixed10"}:
        delta = (sample["maePp"][method] - sample["maePp"]["fixed10"]) * observed_weight
        cap = sum(row["weight"] * row["differencesFromFixed10Pp"][method] for row in withheld)
        bounds[method] = {"min": (delta - cap) / full_weight, "max": (delta + cap) / full_weight}
    return {"formation": formation, "terminal": terminal, "originalIssuers": len(original["roster"]),
            "originalMarketCap": full_weight, "qualifiedCapitalizationShare": observed_weight / full_weight,
            "matched": sample, "largestMatchedIssuer": biggest, "withoutLargestIssuer": ex_largest,
            "changedCases": changed, "paired": paired,
            "withheld": withheld, "candidateMinusFixed10BoundsPp": {key: bounds[key] for key in sorted(bounds)}}


def roll_up(additional):
    priced = read(RESEARCH / "fair-value-priced-growth-score.json")["formations"]
    march = read(RESEARCH / "fair-value-march-2020-interim-score.json")["windows"]
    added = {row["formation"]: row["matched"]["maePp"] for row in additional}
    methods = ("fixed8", "fixed10", "pricedGrowth", "revenueOnly", "revenueAndMargins")
    march_errors = {key: statistics.fmean(row["matched"]["maePp"][key] for row in march) for key in methods}
    march_by_horizon = {row["years"]: row["matched"]["maePp"] for row in march}
    by_horizon = {3: {"2020-03-31": march_by_horizon[3]}, 5: {"2020-03-31": march_by_horizon[5], **added}}
    combined = [march_errors]
    for w in priced:
        current = {k: w["scores"][METHODS[k]]["all"]["maePp"] for k in methods}
        by_horizon[w["horizon"]][w["formation"]] = current
        followup = added.get(w["formation"])
        combined.append({k: (current[k] + followup[k]) / 2 for k in methods} if followup else current)
    fives = by_horizon[5]
    deltas = {day: row["pricedGrowth"] - row["fixed10"] for day, row in sorted(fives.items())}
    without_one = {day: statistics.fmean(delta for other, delta in deltas.items() if other != day) for day in deltas}
    return {
        "threeYearFormations": len(by_horizon[3]),
        "threeYearAverageMaePp": {k: statistics.fmean(row[k] for row in by_horizon[3].values()) for k in methods},
        "fiveYearFormations": len(fives),
        "fiveYearAverageMaePp": {k: statistics.fmean(row[k] for row in fives.values()) for k in methods},
        "fiveYearPricedGrowthMinusFixed10Pp": deltas,
        "fiveYearPricedGrowthMinusFixed10ExcludingFormationPp": without_one,
        "allDistinctFormations": len(combined),
        "allFormationAverageMaePp": {k: statistics.fmean(row[k] for row in combined) for k in methods},
        "weighting": "Average the measured horizons within each formation. Then give each formation equal weight. The March 2020 and September 2021 cohorts use SPY holding weights. The other cohorts use issuer capitalization.",
    }


def compare_dcf(window, original, dcf_archive, registered):
    assert digest(dcf_archive) == registered["forecastSha256"]
    dcf = read(dcf_archive)
    assert window["formation"] == dcf["formation"][:10]
    assert dcf["formationSha256"] == registered["formationManifestSha256"]
    base, = dcf["variants"]
    assert base["growthOffsetPp"] == base["marginOffsetPp"] == 0
    year = dcf["horizons"].index(5)
    rows = {row["ticker"]: row for row in original["roster"]}
    indices = {row["issuerId"]: i for i, row in enumerate(dcf["roster"])}
    matched, without_dcf = [], []
    for price in window["paired"]:
        original_row = rows[price["ticker"]]
        i = indices[original_row["issuerId"]]
        formation = dcf["roster"][i]
        assert all(formation[key] == original_row[key] for key in ("ticker", "securityId", "formationClose", "marketCap"))
        forecasts = {"amberDcf": base["estimates"][i][year], "marketAnchoredDcf": dcf["marketAnchoredEstimates"][i][year]}
        if any(value is None or not math.isfinite(value) or value < 0 for value in forecasts.values()):
            without_dcf.append({"ticker": price["ticker"], "marketCap": price["weight"]})
            continue
        errors = {key: 100 * (value - price["actual"]) / formation["formationClose"] for key, value in forecasts.items()}
        matched.append({**price, "errors": {**price["errors"], **errors}})
    summary = INTERIM["SUMMARY"](matched)
    market_cap = summary.pop("spyHoldingValue")
    return {"forecastSha256": registered["forecastSha256"], "matchedMarketCap": market_cap,
            "eligibleCapitalizationShare": market_cap / window["originalMarketCap"],
            "matched": summary, "qualifiedPricesWithoutDcf": without_dcf}


def compare(earlier, forecast, market, outcome_sha, dcf_directory):
    reg = read(REGISTRATION)
    assert digest(earlier) == reg["formationRostersSha256"]
    assert digest(forecast) == reg["pricedGrowthForecastsSha256"]
    price_origins = {w["formation"]: w for w in read(earlier)["windows"]}
    models = {w["formation"]: w for w in read(forecast)["formations"]}
    urls = read(market / "source-urls.json")
    for window in reg["starts"].values():
        assert all(urls[name] == spec["url"] for name, spec in window["funds"].items())
    sources = {name: {"url": url, "sha256": digest(market / name)} for name, url in urls.items()}
    rows = [one_window(day, reg["starts"][day], price_origins[day], models[day], market) for day in sorted(reg["starts"])]
    dcf_registration = read(RESEARCH / "fair-value-cross-formation-registration.json")["cohorts"]
    for row in rows:
        cohort, registered = next((name, entry) for name, entry in dcf_registration.items()
                                  if entry["formationDate"] == row["formation"])
        row["dcfComparison"] = compare_dcf(row, price_origins[row["formation"]], dcf_directory / f"{cohort}.json", registered)
    return {"role": "additional-five-year-development-comparison", "registrationSha256": digest(REGISTRATION),
            "outcomeArchiveSha256": outcome_sha, "windows": rows, "combinedEvidence": roll_up(rows),
            "sources": sources, "limitation": reg["limits"]}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for key in ("rosters", "forecast", "outcome_directory"):
        cli.add_argument(key, type=Path)
    cli.add_argument("outcome_archive_sha")
    cli.add_argument("dcf_directory", type=Path)
    a = cli.parse_args()
    print(json.dumps(compare(a.rosters, a.forecast, a.outcome_directory, a.outcome_archive_sha, a.dcf_directory), indent=2))
