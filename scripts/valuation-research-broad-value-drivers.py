"""Attribute matched large-company price changes to sales, margins, shares and multiples."""

import argparse
from collections import Counter
import gzip
import json
import math
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research/valuation"
ENDPOINT = runpy.run_path(str(HERE / "valuation-research-operating-endpoint.py"))
READ, HASH = ENDPOINT["READ"], ENDPOINT["HASH"]
RULES = ENDPOINT["registration"]()
METHODS = ("fixed10", "upsideProtected", "growthAtReasonablePrice")


def checked(path, sha):
    assert HASH(path.read_bytes()) == sha, path
    return READ(path)


def annual_operating_income(period):
    return period["operatingIncome"] * 365.2425 / period["days"]


def operating_eps(periods, shares):
    return sum(annual_operating_income(periods[name]) / shares[name] for name in ("current", "prior")) / 2


def match_company(row, filing, facts, close, market, source, formation, terminal, horizon):
    current, shares = row["facts"]["current"], row["shareEvidence"]
    if not shares or current["operatingIncome"] <= 0:
        return "no-positive-starting-earnings-per-share"
    base = {**filing, "periodDays": current["days"]}
    outcome = ENDPOINT["original_values"](facts, base, terminal, horizon, RULES)
    if outcome is None or outcome["periods"]["current"]["operatingIncome"] <= 0:
        return "no-positive-comparable-original-endpoint"
    path = market / (close["ticker"] + ".json")
    assert HASH(path.read_bytes()) == source["sha256"], path
    bridge = ENDPOINT["bridge"](path, formation, terminal, formation, outcome["filing"]["filed"],
                                row["price"], close["observedPrice"], RULES)
    if bridge is None:
        return "split-or-price-basis-unresolved"
    factor, _ = bridge
    observed = outcome["periods"]["current"]
    share_ratio = observed["dilutedShares"] / (factor * shares["current"])
    if not 0.60 <= share_ratio <= 1.67:
        return "share-basis-outside-comparability-band"
    sales_growth = math.log((observed["revenue"] / observed["days"]) / (current["revenue"] / current["days"]))
    margin_growth = math.log((observed["operatingIncome"] / observed["revenue"]) /
                             (current["operatingIncome"] / current["revenue"]))
    share_contribution = -math.log(share_ratio)
    eps_growth = sales_growth + margin_growth + share_contribution
    price_growth = math.log(close["observedPrice"] / row["price"])
    expected_price_growth = math.log1p(.10) * horizon
    # Relative to 10% earnings growth and an unchanged multiple, each quantity
    # is an annualized log contribution. The pieces add back to the price miss.
    raw = {"sales": sales_growth, "margin": margin_growth, "dilution": share_contribution,
           "valuationMultiple": price_growth - eps_growth}
    deviations = raw | {"sales": raw["sales"] - expected_price_growth}
    assert math.isclose(sum(deviations.values()), price_growth - expected_price_growth, abs_tol=1e-10)
    initial_smoothed = operating_eps(row["facts"], shares)
    endpoint_smoothed = factor * operating_eps(outcome["periods"],
                                                {k: v["dilutedShares"] for k, v in outcome["periods"].items()})
    smoothed = math.log(endpoint_smoothed / initial_smoothed) if min(initial_smoothed, endpoint_smoothed) > 0 else None
    forecasts = row["forecasts"][str(horizon)]
    return {"ticker": close["ticker"], "issuerId": row["issuerId"], "securityId": row["securityId"],
            "weight": row["weight"], "initialFiling": filing, "terminalFiling": outcome["filing"],
            "initialPrice": row["price"], "terminalPrice": close["observedPrice"], "splitFactor": factor,
            "annualLogPriceGrowthPct": 100 * price_growth / horizon,
            "annualLogOperatingEarningsPerShareGrowthPct": 100 * eps_growth / horizon,
            "annualLogContributionPct": {name: 100 * value / horizon for name, value in raw.items()},
            "annualLogDeviationFromReferencePct": {name: 100 * value / horizon for name, value in deviations.items()},
            "fixedPathDiagnosticsPct": price_diagnostics(eps_growth, price_growth, expected_price_growth, horizon),
            "smoothedFixedPathDiagnosticsPct": price_diagnostics(smoothed, price_growth, expected_price_growth, horizon)
            if smoothed is not None else None,
            "priceErrorPp": {name: 100 * (forecasts[name] - close["observedPrice"]) / row["price"] for name in METHODS}}


def price_diagnostics(earnings_change, price_change, reference_change, horizon):
    return {"earningsPerShareSurprise": 100 * (earnings_change - reference_change) / horizon,
            "multipleChange": 100 * (price_change - earnings_change) / horizon,
            "totalPriceSurprise": 100 * (price_change - reference_change) / horizon}


def summarize(rows):
    weight = sum(row["weight"] for row in rows)

    def signed_and_absolute(field):
        matched = [row for row in rows if row[field] is not None]
        if not matched:
            return {}
        included_weight = sum(row["weight"] for row in matched)
        return {name: {"weightedMean": sum(r["weight"] * r[field][name] for r in matched) / included_weight,
                       "weightedMeanAbsolute": sum(r["weight"] * abs(r[field][name]) for r in matched) / included_weight}
                for name in matched[0][field]}

    return {"matched": len(rows), "capitalization": weight, "annualLogContributionPct": signed_and_absolute("annualLogContributionPct"),
            "annualLogDeviationFromReferencePct": signed_and_absolute("annualLogDeviationFromReferencePct"),
            "fixedPathDiagnosticsPct": signed_and_absolute("fixedPathDiagnosticsPct"),
            "smoothedMatched": sum(row["smoothedFixedPathDiagnosticsPct"] is not None for row in rows),
            "smoothedFixedPathDiagnosticsPct": signed_and_absolute("smoothedFixedPathDiagnosticsPct"),
            "priceErrorPp": signed_and_absolute("priceErrorPp")}


def evaluate(inputs, outcomes, prices_name, financial_receipt, outcome_receipt, facts):
    pins = financial_receipt["objects"]
    book = checked(inputs / "forecast.json", pins["forecast.json"])
    financials = checked(inputs / "financials.json", pins["financials.json"])
    score = checked(outcomes / prices_name, outcome_receipt["objects"][prices_name])
    formation, terminal, horizon = score["formation"], score["terminal"], score["horizon"]
    assert score["forecastSha256"] == pins["forecast.json"] and book["formation"] == formation
    market = outcomes / "market" if (outcomes / "market").is_dir() else outcomes
    sources = checked(market / "source-manifest.json", score["marketInputManifestSha256"])["sources"]
    origin = {r["securityId"]: r for r in financials["inputRows"][formation]}
    closes = {r["securityId"]: r for r in score["cases"]}
    rows, withheld, capitalization = [], [], 0
    for row in book["rows"]:
        if not row["eligible"]:
            continue
        capitalization += row["weight"]
        sid, cik = row["securityId"], row["issuerId"]
        close = closes[sid]
        if close["status"] != "priced" or not (close["observedPrice"] or 0) > 0:
            match = "market-close-" + close["status"]
        else:
            base = origin[sid]
            assert row["basis"]["accession"] == base["filing"]["accession"] and base["issuerId"] == cik
            match = match_company(row, base["filing"], facts[cik], close, market, sources[close["ticker"] + ".json"],
                                  formation, terminal, horizon)
        if isinstance(match, str):
            withheld.append({"securityId": sid, "ticker": close["ticker"], "weight": row["weight"], "reason": match})
        else:
            rows.append(match)
    overall, large = summarize(rows), summarize([row for row in rows if row["weight"] >= 100e9])
    return {"formation": formation, "terminal": terminal, "horizon": horizon, "summary": overall,
            "matchedCapitalizationShare": overall["capitalization"] / capitalization, "atLeast100B": large,
            "withheldCounts": dict(Counter(r["reason"] for r in withheld)), "withheld": withheld, "rows": rows}


def load_facts(directory):
    manifest = READ(directory / "facts-manifest.json")
    data = {}
    for cik, evidence in manifest.items():
        assert evidence["url"] == f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
        raw = gzip.decompress((directory / "facts" / f"{cik}.json.gz").read_bytes())
        body = json.loads(raw)
        assert HASH(raw) == evidence["sha256"] and int(cik) == int(body["cik"])
        data[cik] = body["facts"]["us-gaap"]
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("march", "december", "december-prices", "facts"):
        parser.add_argument(name.replace("-", "_"), type=Path)
    args = parser.parse_args()
    march = READ(RESEARCH / "fair-value-broad-march-2020-freeze.json")
    december = READ(RESEARCH / "fair-value-broad-december-2021-freeze.json")
    december_prices = READ(RESEARCH / "fair-value-broad-december-2021-rehearsal.json")
    facts = load_facts(args.facts)
    windows = [
        evaluate(args.march, args.march, "five-year-rehearsal.json", march, march["historicalFiveYearRehearsal"], facts),
        evaluate(args.december, args.december_prices, "score.json", december, december_prices, facts),
    ]
    print(json.dumps({"role": "retrospective diagnostic on already opened development outcomes",
                      "factsManifestSha256": HASH((args.facts / "facts-manifest.json").read_bytes()),
                      "windows": windows}, indent=2))


if __name__ == "__main__":
    main()
