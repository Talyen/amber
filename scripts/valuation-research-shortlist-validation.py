"""Test the current individual-stock screening rule on previously studied cohorts."""

import argparse
from collections import Counter
import csv
from datetime import date
import gzip
import json
from pathlib import Path
import runpy
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-shortlist-validation-registration.json"
MARKET_REGISTRATION = RESEARCH / "fair-value-shortlist-market-benchmark-registration.json"
CURRENT = runpy.run_path(str(Path(__file__).with_name("valuation-research-current-stock-screen.py")))
ECONOMICS, NORMAL, OPERATING, READ, HASH = (CURRENT[k] for k in ("ECONOMICS", "NORMAL", "OPERATING", "READ", "HASH"))
CALLS, EXPECTED = (ECONOMICS[k] for k in ("CALLS", "EXPECTED"))
PRIMARY = "growthAtReasonablePrice"
ADDITIONAL = ("normalizedOwnerCash", "reinvestmentDcf", "moatDcf", "researchAdjustedDcf")
METHODS = ("primaryGrowth", "healthyGrowth", "bothGrowthChecks", "multiStyleSupport")


def historic_filing(row, tree, day):
    filing = row.get("filing")
    active = row["facts"]["current"] if row.get("facts") else None
    if isinstance(filing, dict):
        return filing if {"accession", "filed", "periodEnd"} <= filing.keys() and filing["filed"] <= day else None
    if not filing or active is None:
        return None
    # The archived roster pins this accession. Recover the date only from
    # accession-matched facts for the same stated historical period.
    info = {(x["filed"], x["form"]) for x in tree.get("OperatingIncomeLoss", {}).get("units", {}).get("USD", [])
            if x["accn"] == filing and x.get("start") == active["start"] and x["end"] == active["end"]
            and x["val"] == active["operatingIncome"] and x["filed"] <= day and x["form"] in {"10-Q", "10-K"}}
    if len(info) != 1:
        return None
    (filed, form), = info
    return {"accession": filing, "filed": filed, "periodEnd": active["end"], "form": form}


def prepare_formations(directory, cash_file, facts_directory, rules):
    cash_manifest = READ(NORMAL["RECEIPT"])
    assert HASH(cash_file.read_bytes()) == cash_manifest["objects"]["forecasts.json"]
    cash_frozen = READ(cash_file)
    prices, originals = NORMAL["input_books"](directory)
    growth_rules = READ(ECONOMICS["REGISTER"])
    facts = {}
    for cik, digest in cash_frozen["sourceSha256ByCik"].items():
        raw = gzip.decompress((facts_directory / (cik + ".json.gz")).read_bytes())
        assert HASH(raw) == digest
        facts[cik] = json.loads(raw)["facts"].get("us-gaap", {})
    for day, rows in sorted(prices.items()):
        if not any(r.get("shareEvidence") for r in rows):
            continue
        originals_by_cik = {r["issuerId"]: r for r in originals[day]}
        source = {}
        for row in rows:
            cik = row["issuerId"]
            stated = originals_by_cik[cik]
            original = historic_filing(stated, facts.get(cik, {}), day)
            if original and (date.fromisoformat(day) - date.fromisoformat(original["periodEnd"])).days > rules["maxFilingAgeDays"]:
                original = None
            source[cik] = {**stated, "filing": original}
        cash = {r["issuerId"]: r["forecasts"] for r in cash_frozen["formations"][day]["rows"]}
        book = ECONOMICS["forecast_formation"](day, rows, source, cash, facts, growth_rules, verified_debt=True)
        mapped_facts = {r["issuerId"]: facts.get(r["issuerId"], {}) for r in rows}
        yield day, book, source, mapped_facts


def build(directory, cash_file, facts_directory):
    rules = READ(REGISTRATION)
    for file, expected in rules["inputs"].items():
        assert HASH((RESEARCH / file).read_bytes()) == expected, file
    growth_rules = READ(ECONOMICS["REGISTER"])
    cohorts = {}
    for day, book, source, mapped_facts in prepare_formations(directory, cash_file, facts_directory, rules):
        _, mixed, blended_median = CURRENT["growth_comparisons"](book, mapped_facts, day)
        opportunities = []
        for row in book["rows"]:
            cik = row["issuerId"]
            latest_filing = source[cik]["filing"]
            health = CURRENT["balance_sheet_health"]({**row, "filing": latest_filing}, mapped_facts[cik], growth_rules)
            reason = None
            if not latest_filing:
                reason = "filing-evidence-unavailable-or-stale"
            elif not row["signals"] or row["signals"]["revenueGrowth"] <= 0:
                reason = "positive-revenue-growth-unverified"
            elif row["forecasts"]["5"][PRIMARY] is None:
                reason = "comparable-earnings-per-share-unavailable"
            stress = (dict.fromkeys(row["forecasts"]) if reason else
                      CURRENT["longer_period_discounts"](row, book["medianMultiple"], mixed.get(cik), blended_median, growth_rules))
            opportunities.append({k: row[k] for k in ("ticker", "issuerId", "securityId", "price", "weight", "forecasts")} |
                                 {"health": health, "excludedBeforeValuation": reason, "longPeriodDiscounts": stress})
        cohorts[day] = opportunities
    return {"role": rules["role"], "registrationSha256": HASH(REGISTRATION.read_bytes()),
            "cashForecastSha256": READ(NORMAL["RECEIPT"])["objects"]["forecasts.json"], "cohorts": cohorts}


def scores_for(rows, eligibles, marks, method):
    rows = [r for r in rows if r["eligibleForPriceTest"] in eligibles]
    measured = [r for r in rows if marks[r["ticker"]] is not None]
    winners = sum(r["winner"] for r in measured)
    calls = [r for r in rows if method in r["calledBy"]]
    matched = [r for r in calls if marks[r["ticker"]] is not None]
    hits = sum(r["winner"] for r in matched)
    return {"eligible": len(rows), "matched": len(measured), "winners": winners, "flagged": len(calls),
            "matchedCalls": len(matched), "hits": hits, "falsePositives": len(matched) - hits,
            "missedWinners": winners - hits}


def market_closes(path):
    with path.open() as handle:
        return {r["observation_date"]: float(r["SP500"]) for r in csv.DictReader(handle) if r["SP500"] not in ("", ".")}


def market_path(path):
    registration = READ(MARKET_REGISTRATION)
    assert HASH(path.read_bytes()) == registration["rawSha256"]
    assert HASH(REGISTRATION.read_bytes()) == registration["shortlistRegistrationSha256"]
    data = market_closes(path)
    return {(day, int(h)): (end, data[end] / data[day]) for day, horizons in registration["terminalSessions"].items()
            for h, end in horizons.items()}


def forward_market_factor(market_file, market_source, formation, terminal):
    source = urlsplit(market_source["url"])
    assert (source.scheme, source.netloc, source.path) == ("https", "fred.stlouisfed.org", "/graph/fredgraph.csv")
    assert parse_qs(source.query)["id"] == ["SP500"]
    assert HASH(market_file.read_bytes()) == market_source["sha256"]
    index = market_closes(market_file)
    return index[terminal] / index[formation]


def evaluate(frozen_file, directory, market_file=None):
    rules = READ(REGISTRATION)
    book = READ(frozen_file)
    assert book["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    already_scored = EXPECTED["validation_inputs"](directory)[1]
    reference = READ(CALLS["REGISTRATION"])
    results = []
    realized_market = market_path(market_file) if market_file else None
    market_results = []
    for (day, horizon), sample in already_scored.items():
        if day not in book["cohorts"]:
            continue
        rows = book["cohorts"][day]
        marks = {r["ticker"]: None for r in rows} | {r["ticker"]: v for r, v in sample["matched"]}
        NORMAL["verify_roster"](rows, sample["rows"], horizon)
        for rate in reference["benchmarkRates"]:
            evaluated = []
            for row in rows:
                if row["excludedBeforeValuation"]:
                    continue
                price = row["price"]
                benchmark = price * (1 + rate) ** horizon
                hurdle = benchmark / (1 - reference["minimumDiscount"])
                mark = marks[row["ticker"]]
                estimates = row["forecasts"][str(horizon)]
                primary = estimates[PRIMARY] >= hurdle
                healthy = row["health"]["pass"]
                stress = row["longPeriodDiscounts"][str(horizon)]
                # The sensitivity was recorded on the 10% path. Convert back
                # to a horizon price before applying the 8% sensitivity path.
                implied_horizon_price = estimates["fixed10"] / (1 - stress) if stress is not None else None
                longer = implied_horizon_price is not None and implied_horizon_price >= hurdle
                support = [m for m in ADDITIONAL if estimates[m] is not None and estimates[m] >= hurdle]
                passed = (primary, healthy and primary, healthy and primary and longer,
                          healthy and primary and longer and bool(support))
                evaluated.append({"ticker": row["ticker"], "issuerId": row["issuerId"], "weight": row["weight"],
                                  "actual": mark, "startPrice": price, "hurdle": hurdle, "winner": None if mark is None else mark >= hurdle,
                                  "calledBy": [m for m, yes in zip(METHODS, passed, strict=True) if yes],
                                  "eligibleForPriceTest": "healthy" if healthy else "growing",
                                  "longerComparisonAvailable": implied_horizon_price is not None,
                                  "supportingMethods": support})
            all_active = {"healthy", "growing"}
            healthy_only = {"healthy"}
            coverage = {"qualifiedGrowing": len(evaluated),
                        "qualifiedHealthyGrowing": sum(r["eligibleForPriceTest"] == "healthy" for r in evaluated)}
            results.append({"formation": day, "horizon": horizon, "referenceAnnualRate": rate, **coverage,
                            "allGrowing": {m: scores_for(evaluated, all_active, marks, m) for m in METHODS},
                            "healthyGrowingMatched": {m: scores_for(evaluated, healthy_only, marks, m) for m in METHODS},
                            "calls": [r for r in evaluated if r["calledBy"]]})
            if realized_market is not None and rate == reference["benchmarkRates"][0]:
                end, index_factor = realized_market[(day, horizon)]
                outcomes = {}
                for label, multiple in (("beatIndex", 1.0), ("beatIndexBy25Pct", 1 / (1 - reference["minimumDiscount"]))):
                    indexed = [{**r, "winner": None if r["actual"] is None else
                                r["actual"] > r["startPrice"] * index_factor * multiple} for r in evaluated]
                    outcomes[label] = {
                        group: {m: scores_for(indexed, scope, marks, m) for m in METHODS}
                        for group, scope in (("allGrowing", all_active), ("healthyGrowingMatched", healthy_only))
                    }
                market_results.append({"formation": day, "horizon": horizon, "terminal": end,
                                       "indexPriceReturn": index_factor - 1, **outcomes})
    totals = {}
    for horizon in sorted({row["horizon"] for row in results}):
        totals[str(horizon)] = {}
        for rate in reference["benchmarkRates"]:
            windows = [r for r in results if r["horizon"] == horizon and r["referenceAnnualRate"] == rate]
            total_by_group = {}
            for group in ("allGrowing", "healthyGrowingMatched"):
                scopes = {}
                for method in METHODS:
                    aggregate = Counter()
                    for row in windows:
                        aggregate.update(row[group][method])
                    scopes[method] = {**aggregate, "precision": aggregate["hits"] / aggregate["matchedCalls"] if aggregate["matchedCalls"] else None,
                                      "baseRate": aggregate["winners"] / aggregate["matched"] if aggregate["matched"] else None,
                                      "recall": aggregate["hits"] / aggregate["winners"] if aggregate["winners"] else None}
                total_by_group[group] = scopes
            totals[str(horizon)][str(rate)] = {"formationCount": len(windows), **total_by_group}
    result = {"role": rules["role"], "registrationSha256": book["registrationSha256"], "forecastSha256": HASH(frozen_file.read_bytes()),
              "totals": totals, "windows": results, "unmeasuredMatureHorizons": sorted({3, 5, 7} - {r["horizon"] for r in results})}
    if realized_market is not None:
        assert len(market_results) == len(realized_market)
        market_totals = {}
        for horizon in sorted({r["horizon"] for r in market_results}):
            market_totals[str(horizon)] = {}
            for outcome in ("beatIndex", "beatIndexBy25Pct"):
                aggregate = {}
                for group in ("allGrowing", "healthyGrowingMatched"):
                    aggregate[group] = {}
                    for method in METHODS:
                        combined = Counter()
                        for row in market_results:
                            if row["horizon"] == horizon:
                                combined.update(row[outcome][group][method])
                        aggregate[group][method] = {**combined,
                            "precision": combined["hits"] / combined["matchedCalls"] if combined["matchedCalls"] else None,
                            "baseRate": combined["winners"] / combined["matched"] if combined["matched"] else None,
                            "recall": combined["hits"] / combined["winners"] if combined["winners"] else None}
                market_totals[str(horizon)][outcome] = aggregate
        result["realizedIndexComparison"] = {"registrationSha256": HASH(MARKET_REGISTRATION.read_bytes()),
                                             "totals": market_totals, "windows": market_results}
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("freeze", "score"))
    parser.add_argument("restored", type=Path)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--facts", type=Path)
    parser.add_argument("--market", type=Path)
    args = parser.parse_args()
    result = build(args.restored, args.archive, args.facts) if args.command == "freeze" else evaluate(args.archive, args.restored, args.market)
    print(json.dumps(result, indent=2))
