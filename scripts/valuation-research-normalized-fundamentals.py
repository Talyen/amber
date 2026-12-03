"""Freeze and evaluate fixed earnings-per-share and owner-cash valuation rules."""

import argparse
from datetime import date
import gzip
import json
import math
from pathlib import Path
import runpy
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-normalized-fundamentals-registration.json"
RECEIPT = RESEARCH / "fair-value-normalized-fundamentals-freeze.json"
EXPECTED = runpy.run_path(str(Path(__file__).with_name("valuation-research-expected-price.py")))
CALLS = runpy.run_path(str(Path(__file__).with_name("valuation-research-undervaluation.py")))
READ, HASH = EXPECTED["READ"], EXPECTED["HASH"]


def input_books(directory):
    prior = directory / "earlier/forecasts.json"
    assert HASH(prior.read_bytes()) == READ(RESEARCH / "fair-value-earnings-power-archive.json")["objects"]["forecasts.json"]
    fundamentals = {book["formation"]: book["issuers"] for book in READ(prior)["formations"]}
    prices = EXPECTED["PRIOR"]["frozen_file"](directory / "operating-forecasts.json",
                                            "fair-value-operating-per-share-freeze.json", "forecasts.json")["formations"]
    for name, freeze, key, eligible in (
        ("five/forecast.json", "september-2021-five-year", "forecast.json", "included"),
        ("march-2020-forecast.json", "march-2020-seven-year", "forecast.json", "included"),
        ("september-2003-forecasts.json", "september-2003-seven-year", "forecasts.json", "included"),
        ("december-2020-forecast.json", "december-2020-forward-review", "forecast.json", "eligible"),
        ("december-2021-forecast.json", "december-2021-forward-review", "forecast.json", "eligible"),
    ):
        book = EXPECTED["PRIOR"]["frozen_file"](directory / name, f"fair-value-{freeze}-freeze.json", key)
        fundamentals[book["formation"]] = book[eligible]
        if eligible == "eligible":
            prices[book["formation"]] = book[eligible]
    assert set(fundamentals) == set(prices)
    return prices, fundamentals


def annual_cash_margins(facts, day, rules):
    tagged = {}
    first_reports = {}
    for field, tags in rules["cashFlowTags"].items():
        tagged[field] = {}
        for tag in tags:
            for fact in facts.get(tag, {}).get("units", {}).get("USD", []):
                if fact["form"] != "10-K" or fact["filed"] >= day or not fact.get("start"):
                    continue
                days = (date.fromisoformat(fact["end"]) - date.fromisoformat(fact["start"])).days + 1
                if not 345 <= days <= 385:
                    continue
                end = fact["end"]
                filing = (fact["filed"], fact["accn"])
                key = (end, filing, fact["start"], tag)
                tagged[field].setdefault(key, set()).add(fact["val"])
                if field == "revenue":
                    first_reports[end] = min(first_reports.get(end, filing), filing)
    selected = sorted(first_reports, reverse=True)[:rules["annualMarginYears"]]
    if len(selected) < rules["annualMarginYears"]:
        return []
    periods = []
    for end in selected:
        date_filed, accession = filing = first_reports[end]
        values = {}
        starts = {start for period, f, start, _ in tagged["revenue"] if period == end and f == filing}
        if len(starts) != 1:
            return []
        start = starts.pop()
        for field, tags in rules["cashFlowTags"].items():
            for tag in tags:
                candidates = tagged[field].get((end, filing, start, tag))
                if candidates:
                    if len(candidates) != 1:
                        return []
                    values[field] = next(iter(candidates))
                    break
        if len(values) != len(tagged) or values["revenue"] <= 0 or min(values["capitalSpending"], values["stockCompensation"]) < 0:
            return []
        owner_cash = values["operatingCash"] - values["capitalSpending"] - values["stockCompensation"]
        periods.append({"start": start, "end": end, "filed": date_filed, "accession": accession,
                        **values, "ownerCashMargin": owner_cash / values["revenue"]})
    age = (date.fromisoformat(day) - date.fromisoformat(periods[0]["end"])).days
    continuous = all(345 <= (date.fromisoformat(a["end"]) - date.fromisoformat(b["end"])).days <= 385
                     for a, b in zip(periods, periods[1:]))
    return periods if age <= 470 and continuous else []


def freeze(directory, source):
    rules = READ(REGISTRATION)
    prices, references = input_books(directory)
    horizons = READ(EXPECTED["OP"]["REGISTRATION"])["horizons"]
    nominal = READ(CALLS["REGISTRATION"])["benchmarkRates"][0]
    ciks = {r["issuerId"] for rows in prices.values() for r in rows}
    sources, facts = {}, {}
    for cik in sorted(ciks):
        path = source / (cik + ".json.gz")
        if path.is_file():
            raw = gzip.decompress(path.read_bytes())
            company = json.loads(raw)
            assert int(company["cik"]) == int(cik)
            sources[cik] = HASH(raw)
            facts[cik] = company["facts"].get("us-gaap", {})
    book = {}
    for day, rows in sorted(prices.items()):
        refs = {r["issuerId"]: r for r in references[day]}
        enriched = []
        for row in rows:
            cik = row["issuerId"]
            original = refs[cik]
            assert original["ticker"] == row["ticker"] and original["formationClose"] == row["price"]
            basis = {"earningsPerShare": None, "cashPerShare": None, "cashPeriods": []}
            if row["shareEvidence"] is not None and original["facts"] is not None:
                current, prior = (original["facts"][name] for name in ("current", "prior"))
                annual_sales = current["revenue"] / current["days"] * 365.2425
                sales_per_share = annual_sales / row["shareEvidence"]["current"]
                operating_margin = statistics.fmean(p["operatingIncome"] / p["revenue"] for p in (current, prior))
                cash_periods = annual_cash_margins(facts.get(cik, {}), day, rules)
                cash_margin = statistics.median(p["ownerCashMargin"] for p in cash_periods) if cash_periods else None
                basis.update({"earningsPerShare": sales_per_share * operating_margin,
                              "cashPerShare": None if cash_margin is None else sales_per_share * cash_margin,
                              "cashPeriods": cash_periods})
            enriched.append({"ticker": row["ticker"], "issuerId": cik, "price": row["price"], "weight": row["weight"],
                             "securityId": row["securityId"], "relativeLogGrowth": row["features"][0],
                             "signals": original["signals"], "basis": basis, "forecasts": row["forecasts"]})
        fields = {"normalizedOperatingEarnings": "earningsPerShare", "normalizedOwnerCash": "cashPerShare"}
        multiples = {}
        for name, field in fields.items():
            available = [r["price"] / r["basis"][field] for r in enriched if (r["basis"][field] or 0) > 0]
            multiples[name] = statistics.median(available) if len(available) >= rules["minimumPeerIssuers"] else None
        for row in enriched:
            fade = rules["growthPersistence"]
            bound = rules["maxRelativeAnnualLogGrowth"]
            growth = max(-bound, min(bound, row["relativeLogGrowth"]))
            for horizon in horizons:
                factor = (1 + nominal) ** horizon * math.exp(growth * (1 - fade ** horizon) / (1 - fade))
                forecast = row["forecasts"][str(horizon)]
                for name, field in fields.items():
                    level = row["basis"][field]
                    forecast[name] = factor * level * multiples[name] if multiples[name] is not None and (level or 0) > 0 else None
                both = [forecast[name] for name in fields]
                forecast["earningsAndCash"] = statistics.fmean(both) if None not in both else None
        book[day] = {"referenceMultiples": multiples, "rows": enriched}
    return {"role": rules["role"], "registrationSha256": HASH(REGISTRATION.read_bytes()), "sourceSha256ByCik": sources, "formations": book}


def evaluate_window(day, horizon, rows, outcomes, rules):
    call_rules = READ(CALLS["REGISTRATION"])
    forecasts = rules["methods"]
    results = {}
    for group, methods in (("earnings", forecasts[:1]), ("matchedCashAndEarnings", forecasts)):
        common = [r for r in rows if all(r["forecasts"][str(horizon)][m] is not None for m in methods)]
        signals = {r["issuerId"]: r["signals"] for r in common}
        selected = {**call_rules, "models": ["upsideProtected", "fixed10", *methods]}
        calls = CALLS["evaluate"](common, signals, outcomes, horizon, selected)
        measured = [{**r, "errors": {m: 100 * (r["forecasts"][str(horizon)][m] - outcomes[r["ticker"]]) / r["price"]
                                     for m in selected["models"]}}
                    for r in common if outcomes[r["ticker"]] is not None and r["signals"] and r["signals"]["revenueGrowth"] > 0]
        results[group] = {"formation": day, "horizon": horizon, "modelCoverage": len(common),
                          "totalCompanies": len(rows), "eligibleCoverageWeight": sum(r["weight"] for r in common) / sum(r["weight"] for r in rows),
                          "errors": EXPECTED["loss_summary"](measured, selected["models"]) if measured else None, **calls}
    return results


def verify_roster(rows, baseline, horizon):
    keys = ("ticker", "issuerId", "securityId", "price", "weight")
    for row, reference in zip(rows, baseline, strict=True):
        assert all(row[k] == reference[k] for k in keys)
        for method in ("upsideProtected", "fixed10"):
            assert row["forecasts"][str(horizon)][method] == reference["forecasts"][str(horizon)][method]


def forward(forecast_file, day, horizon, terminal, original_sha, baseline, marks):
    freeze_receipt = READ(RECEIPT)
    key = freeze_receipt["forward"]
    assert (day, horizon, terminal, original_sha) == (key["formation"], key["horizon"], key["terminal"], key["priorSha256"])
    assert freeze_receipt["registeredAtUtc"] < key["scheduledCloseUtc"]
    assert HASH(forecast_file.read_bytes()) == freeze_receipt["objects"]["forecasts.json"]
    archive = READ(forecast_file)
    assert archive["registrationSha256"] == freeze_receipt["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    rows = archive["formations"][day]["rows"]
    verify_roster(rows, baseline, horizon)
    return evaluate_window(day, horizon, rows, marks, READ(REGISTRATION))


def score(directory, frozen_file):
    rules = READ(REGISTRATION)
    frozen = READ(frozen_file)
    assert frozen["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    _, samples, _, _, _, _ = EXPECTED["validation_inputs"](directory)
    call_rules = READ(CALLS["REGISTRATION"])
    windows = {"earnings": [], "matchedCashAndEarnings": []}
    for (day, horizon), sample in samples.items():
        rows = frozen["formations"][day]["rows"]
        verify_roster(rows, sample["rows"], horizon)
        outcomes = {r["ticker"]: None for r in rows} | {r["ticker"]: actual for r, actual in sample["matched"]}
        for group, result in evaluate_window(day, horizon, rows, outcomes, rules).items():
            windows[group].append(result)
    result = {}
    for group, records in windows.items():
        methods = rules["methods"][:1] if group == "earnings" else rules["methods"]
        primary = {**call_rules, "models": ["upsideProtected", "fixed10", *methods]}
        totals = CALLS["summarize"](records, primary)
        for record in records:
            for entry in record["benchmarks"].values():
                entry["calls"] = [r for r in entry.pop("companies") if r["flaggedBy"]]
        result[group] = {"byHorizon": totals, "windows": records}
    return {"role": rules["role"], "forecastSha256": HASH(frozen_file.read_bytes()),
            "registrationSha256": frozen["registrationSha256"], "results": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("freeze", "score"))
    parser.add_argument("restored", type=Path)
    parser.add_argument("sources_or_forecast", type=Path)
    args = parser.parse_args()
    report = (freeze(args.restored, args.sources_or_forecast) if args.command == "freeze"
              else score(args.restored, args.sources_or_forecast))
    print(json.dumps(report, indent=2))
