"""Join frozen forecast alternatives on already exposed original-share outcomes."""

import argparse
import json
import math
from pathlib import Path
import runpy


HERE = Path(__file__).resolve().parent
TRAILING = runpy.run_path(str(HERE / "valuation-research-trailing-multiple.py"))
READ, HASH, RESEARCH, pinned = (TRAILING[key] for key in ("READ", "HASH", "RESEARCH", "pinned"))
REGISTER = RESEARCH / "fair-value-model-sweep-registration.json"
CAPPED = TRAILING["CAPPED"]


def pack(outcomes, cache, forecast_paths):
    rules = READ(REGISTER)
    sample = pinned(RESEARCH / "fair-value-operating-acceleration-registration.json", rules["formationRegistrationSha256"])
    sources = rules["sources"]
    receipts = [pinned(RESEARCH / f"fair-value-{source['receipt']}-receipt.json", source["sha256"]) for source in sources]
    digests = [receipt["objects"]["forecasts.json"] for receipt in receipts]
    paths = [cache / digest for digest in digests] if cache else forecast_paths
    books = [pinned(path, digest) for path, digest in zip(paths, digests, strict=True)]
    methods = [method for source in sources for method in source["methods"]]
    assert len(methods) == len(set(methods)) and methods[0] == CAPPED
    for book, receipt in zip(books, receipts, strict=True):
        assert book["registrationSha256"] == receipt["registrationSha256"]
    panels = {}
    for name, scope in sample["cohorts"].items():
        if "development" not in scope:
            continue
        day, study = scope["formation"], scope["development"]
        horizon = str(study["horizon"])
        originals = books[0]["cohorts"][name]
        assert originals["formation"] == day
        eligible = {row["securityId"]: row for row in originals["rows"] if row["healthy"]}
        archived = [book["cohorts"][name]["rows"] for book in books[1:]]
        assert all(rows.keys() == eligible.keys() for rows in archived)
        outcome = pinned(outcomes / name / "outcome.json", study["files"]["outcome.json"])
        assert (outcome["formation"], outcome["horizon"]) == (day, int(horizon))
        assert (outcome.get("forecastSha256") or outcome["originalForecastSha256"]) == scope["files"]["forecast.json"]
        benchmark_file = outcomes / name / "sp500.csv"
        assert HASH(benchmark_file.read_bytes()) == study["files"]["sp500.csv"]
        closes = TRAILING["BROAD"]["V"]["market_closes"](benchmark_file)
        terminal = outcome["terminal"]
        prices = {row["securityId"]: row for row in outcome["cases"]}
        rows = []
        for sid, row in sorted(eligible.items()):
            quote = row["price"]
            observed = prices[sid]["observedPrice"]
            assert observed is None or abs(prices[sid]["impliedFormationClose"] / quote - 1) <= 0.015
            original = row["forecasts"][horizon]
            values = [original[method] / quote for method in sources[0]["methods"]]
            for source, forecasts in zip(sources[1:], archived, strict=True):
                alternative = forecasts[sid]
                assert all(alternative[key] == row[key] for key in ("issuerId", "price", "weight"))
                target = alternative["forecasts"][horizon]
                assert math.isclose(target[CAPPED], original[CAPPED], rel_tol=1e-12)
                values.extend(target[method] / quote for method in source["methods"])
            assert all(math.isfinite(value) and value > 0 for value in values)
            rows.append({"issuerId": row["issuerId"], "capitalization": row["weight"],
                         "actual": None if observed is None else observed / quote, "forecastRatios": values})
        assert len({row["issuerId"] for row in rows}) == len(rows)
        panels.setdefault(horizon, []).append({"formation": day, "terminal": terminal, "rows": rows,
                                                "indexRatio": closes[terminal] / closes[day]})
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "methods": methods, "panels": panels}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("outcomes", type=Path)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--cache", type=Path)
    inputs.add_argument("--forecasts", nargs="+", type=Path)
    args = parser.parse_args()
    print(json.dumps(pack(args.outcomes, args.cache, args.forecasts), separators=(",", ":"), allow_nan=False))
