"""Evaluate a maturity-matched Treasury reference on frozen company forecasts."""

import argparse
from bisect import bisect_right
from csv import DictReader
from datetime import date, timedelta
import json
import math
from pathlib import Path
import runpy


HERE = Path(__file__).resolve().parent
CALLS = runpy.run_path(str(HERE / "valuation-research-capital-weighted-calls.py"))
ENGINE, RANGES, HASH, READ, RESEARCH = (CALLS[key] for key in ("ENGINE", "RANGES", "HASH", "READ", "RESEARCH"))
VERIFY = RANGES["verified"]
REGISTER = RESEARCH / "fair-value-treasury-reference-registration.json"
SNAPSHOT = RESEARCH / "company-decisions-2026-12-01.json"
PRICE_REFERENCE = "treasuryPricePath"
ENTRY_REFERENCES = ("fixed8", "fixed10", "treasury")


def read_curve(directory, rules):
    curves = {}
    for horizon, spec in rules["rates"].items():
        series = spec["series"]
        path = directory / f"{series}.csv"
        if HASH(path.read_bytes()) != spec["sha256"]:
            raise ValueError(f"Changed Treasury series {series}")
        with path.open(newline="") as stream:
            reader = DictReader(stream)
            assert reader.fieldnames == ["observation_date", series]
            values = [(date.fromisoformat(row["observation_date"]), float(row[series]) / 100)
                      for row in reader if row[series] not in ("", ".")]
        dates, rates = map(list, zip(*values, strict=True))
        assert dates == sorted(set(dates))
        assert all(math.isfinite(rate) and rate >= -0.01 for rate in rates)
        curves[horizon] = dates, rates
    return curves


def reference(curves, rules, formation, horizon):
    dates, rates = curves[horizon]
    cutoff = date.fromisoformat(formation) - timedelta(days=rules["formationLagCalendarDays"])
    offset = bisect_right(dates, cutoff) - 1
    if offset < 0 or (cutoff - dates[offset]).days > rules["formationLagCalendarDays"]:
        raise ValueError(f"No recent Treasury rate at the cutoff for {formation} and {horizon} years")
    return {"observationDate": dates[offset].isoformat(), "treasuryYield": rates[offset],
            "annualPriceReference": rates[offset] + rules["spread"]}


def compare(windows, horizon, curves, rules):
    years = int(horizon)
    standard, discount = rules["referenceRate"], rules["discount"]
    model = rules["companyMethods"][horizon]
    price_methods = ("fixed8", "fixed10", PRICE_REFERENCE, model)
    losses, entries, coverage = [], [], []
    call_counts = {name: {"knownHits": 0, "matchedCalls": 0, "missingCalls": 0} for name in ENTRY_REFERENCES}
    winners = 0
    for window in sorted(windows, key=lambda value: value["formation"]):
        basis = reference(curves, rules, window["formation"], horizon)
        rates = dict(zip(ENTRY_REFERENCES, (0.08, standard, basis["annualPriceReference"]), strict=True))
        rows, matched = [], []
        for row in window["paired"] + window["unresolved"]:
            forecasts = row["forecasts"]
            terminal = forecasts[model]
            # Normalize entry scores to the common comparator used by the call evaluator.
            scores = {name: terminal * ((1 + standard) / (1 + rate)) ** years for name, rate in rates.items()}
            rows.append(row | {"issuerId": row.get("issuerId", row["name"]), "forecasts": scores})
            eligible_winner = row["observed"] is not None and row["observed"] > row["price"] * row["indexRatio"] / (1 - discount)
            winners += eligible_winner
            for name, rate in rates.items():
                if terminal * (1 - discount) / (1 + rate) ** years >= row["price"]:
                    call_counts[name]["knownHits"] += eligible_winner
                    call_counts[name]["matchedCalls"] += row["observed"] is not None
                    call_counts[name]["missingCalls"] += row["observed"] is None
            if row["observed"] is not None:
                matched.append(row | {"forecasts": forecasts | {
                    PRICE_REFERENCE: row["price"] * (1 + rates["treasury"]) ** years}})
        if matched:
            losses.append(ENGINE["losses"](matched, price_methods))
        entries.append(rows)
        coverage.append({field: window[field] for field in ("formation", "terminal", "eligible", "weightCoverage")}
                        | {"matched": len(matched), "reference": basis})
    return {"modelForEntryComparisons": model, "formations": coverage, "majorOutperformers": winners,
            "priceError": ENGINE["pool"](losses, price_methods),
            "calls": call_counts,
            "capitalWeightedCalls": ENGINE["capital_weighted_calls"](
                entries, ENTRY_REFERENCES, years, standard, discount)["methods"]}


def dated_snapshot(snapshot, curves, rules, caps):
    reports = {}
    day = snapshot["formation"]
    for horizon, method in rules["companyMethods"].items():
        years = int(horizon)
        basis = reference(curves, rules, day, horizon)
        rates = dict(zip(ENTRY_REFERENCES, (0.08, rules["referenceRate"], basis["annualPriceReference"]), strict=True))
        qualified = {name: [] for name in rates}
        changed = []
        for row in snapshot["companies"]:
            if not row["healthyGrowth"]:
                continue
            value = {name: projected["horizonPrice"] for name, projected in row["horizons"][horizon]["forecasts"].items()}
            quote = row["formationPrice"]
            lead, growth = value["upsideProtected"], value["growthAtReasonablePrice"]
            limit = quote * caps["adjustmentCapAsShareOfFormationPrice"]
            increment = max(-limit, min(limit, caps["growthWeight"] * (growth - lead))) if growth is not None else 0
            terminal = lead + increment if method == "equalBlendCappedAt40Pct" else value[method]
            threshold = {name: terminal * (1 - rules["discount"]) / (1 + rate) ** years for name, rate in rates.items()}
            for name, price in threshold.items():
                if quote <= price:
                    qualified[name].append(row["ticker"])
            if (quote <= threshold["fixed10"]) != (quote <= threshold["treasury"]):
                changed.append({"ticker": row["ticker"], "marketCap": row["marketCapitalizationProxy"],
                                "snapshotClose": quote, "maximumEntry": threshold})
        reports[horizon] = {"reference": basis, "discountCalls": {name: sorted(rows) for name, rows in qualified.items()},
                            "changedVsFixed10": sorted(changed, key=lambda row: -row["marketCap"])}
    return {"formation": day, "horizons": reports}


def run(capped, march, january, june, june_audit, older, crisis, rates):
    rules = READ(REGISTER)
    cfg = VERIFY(RANGES["REGISTRATION"], rules["rangeRegistrationSha256"])
    caps = VERIFY(RANGES["CAPS"]["REGISTER"], rules["capRegistrationSha256"])["candidates"]
    snapshot = VERIFY(SNAPSHOT, rules["snapshotSha256"])
    curves = read_curve(rates, rules)
    nominal = rules["referenceRate"]
    modern_cap = cfg["modernMinimumCapitalization"]
    modern = RANGES["modern_cohorts"](capped, march, nominal, modern_cap, caps)
    windows = {
        "3": [window for window in modern if window["horizon"] == 3],
        "5": CALLS["rehearsal_cohorts"](capped, march, january, june, june_audit, 5, nominal, modern_cap),
        "7": list(RANGES["legacy_cohorts"](older, crisis, nominal, cfg["olderMinimumCapitalization"])),
    }
    return {"registrationSha256": HASH(REGISTER.read_bytes()),
            "development": {h: compare(values, h, curves, rules) for h, values in windows.items()},
            "snapshot": dated_snapshot(snapshot, curves, rules, caps["equalBlendCappedAt40Pct"])}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("capped", "march", "january", "june", "june_audit", "older", "crisis", "rates"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(run(**vars(args)), indent=2, sort_keys=True, allow_nan=False))
