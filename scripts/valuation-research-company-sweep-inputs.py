"""Pack previously scored original-share price evidence for the company sweep."""

import argparse
import json
from hashlib import sha256
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
CALENDAR = runpy.run_path(str(HERE / "valuation-research-company-calendar-evidence.py"))
READ, RANGES, RESEARCH = (CALENDAR[key] for key in ("READ", "RANGES", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-company-sweep-registration.json"
CAPPED = CALENDAR["CANDIDATE"]
METHODS = ("upsideProtected", "growthAtReasonablePrice", CAPPED, "fixed8", "fixed10")


def pack(calendar_args, year_2000_path):
    registration = READ(REGISTER)
    for file, digest in registration["inputs"].items():
        RANGES["verified"](RESEARCH / file, digest)
    groups = CALENDAR["comparison_panels"](*calendar_args)
    sensitivity = CALENDAR["comparison_panels"](*calendar_args, minimum_modern_capitalization=50e9)
    groups |= {label + "Above50B": sensitivity[label] for label in ("modernThreeYear", "modernFiveYear")}
    receipt = READ(RESEARCH / "fair-value-december-2000-five-year-receipt.json")
    year_2000 = RANGES["verified"](year_2000_path, receipt["objects"]["score.json"])
    rows = [row | {"weight": row["capitalizationProxy"], "relativeActualToForecast": row["observed"]}
            for row in year_2000["rows"] if row["capitalizationProxy"] >= 100e9]
    groups["december2000FiveYear"] = (5, [RANGES["make_cohort"](year_2000["formation"], year_2000["terminal"], 5, rows)])
    result = {}
    for label, (horizon, windows) in groups.items():
        series = []
        for window in sorted(windows, key=lambda item: item["formation"]):
            candidates = window["paired"] + window["unresolved"]
            ids = [row.get("issuerId", row["name"]) for row in candidates]
            assert len(set(ids)) == len(ids)
            assert all(row["indexRatio"] == candidates[0]["indexRatio"] for row in candidates)
            data = [{"id": sid, "weight": row["weight"],
                     "actual": None if row["observed"] is None else row["observed"] / row["price"],
                     "forecasts": {model: row["forecasts"][model] / row["price"] for model in METHODS}}
                    for sid, row in zip(ids, candidates, strict=True)]
            series.append({"formation": window["formation"], "terminal": window["terminal"],
                           "indexRatio": candidates[0]["indexRatio"], "rows": sorted(data, key=lambda row: row["id"])})
        result[label] = {"horizon": horizon, "formations": series}
    return {"registrationSha256": sha256(REGISTER.read_bytes()).hexdigest(), "role": "development comparison panels", "panels": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    keys = ("capped", "march", "january", "june", "june_audit", "older", "crisis", "legacy_forecast", "legacy_outcome")
    for name in (*keys, "year_2000"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(pack([getattr(args, name) for name in keys], args.year_2000), indent=2, sort_keys=True, allow_nan=False))
