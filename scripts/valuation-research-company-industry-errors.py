"""Attribute frozen forecast errors using dated filing industry groups."""

import argparse
from datetime import datetime
import json
import math
from pathlib import Path
import runpy
from statistics import fmean


HERE = Path(__file__).resolve().parent
CHALLENGERS = runpy.run_path(str(HERE / "valuation-research-challenger-error-attribution.py"))
GROWTH, MARGIN, ATTRIBUTION, READ, HASH, RESEARCH, pinned = (
    CHALLENGERS[key] for key in ("GROWTH", "MARGIN", "ATTRIBUTION", "READ", "HASH", "RESEARCH", "pinned"))
REGISTER = RESEARCH / "fair-value-company-industry-errors-registration.json"
RECEIPT = RESEARCH / "fair-value-company-industry-errors-receipt.json"
CLASSIFICATIONS = RESEARCH / "fair-value-company-industry-classifications.json"
METHODS = (*GROWTH["METHODS"], MARGIN["CANDIDATE"], MARGIN["FLAT"])


def plan():
    rules = READ(REGISTER)
    return rules, {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def freeze_classifications(formations, health):
    _, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    recovery = inputs["fair-value-recover-balance-forward-registration.json"]
    forecasts = pinned(health, recovery["forecastSha256"])
    classifications = []
    for name, scope in sample["cohorts"].items():
        day, files = scope["formation"], scope["files"]
        data = pinned(formations / name / "financials.json", files["financials.json"])
        original = pinned(formations / name / "forecast.json", files["forecast.json"])
        bases = {row["securityId"]: row["basis"] for row in original["rows"] if row.get("basis")}
        assert original["formation"] == day and original["inputSha256"] == files["financials.json"]
        filings = {row["securityId"]: row["filing"] for row in data["inputRows"][day]}
        for row in forecasts["cohorts"][name]["rows"]:
            if not row["healthy"]:
                continue
            sid = row["securityId"]
            filing = filings[sid]
            assert filing["accession"] == bases[sid]["accession"] and filing["filed"] <= day
            assert str(filing["cik"]).zfill(10) == row["issuerId"]
            sic = str(filing.get("sic", "")).zfill(4)
            valid = len(sic) == 4 and sic.isascii() and sic.isdigit() and int(sic) >= 100
            classifications.append({key: row[key] for key in ("issuerId", "securityId")} | {
                "formation": day, "accession": filing["accession"], "sic": sic if valid else None,
                "industry": sic[:2] if valid else None})
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": recovery["forecastSha256"],
            "companies": classifications}


def checked_classifications(path, rows, formation):
    receipt = READ(RECEIPT)
    raw = pinned(path, receipt["classificationSha256"])
    assert raw["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    available = {row["securityId"]: row for row in raw["companies"] if row["formation"] == formation}
    assert available.keys() == {row["securityId"] for row in rows}
    assert all(available[row["securityId"]]["issuerId"] == row["issuerId"] for row in rows)
    return available, {key: raw[key] for key in ("registrationSha256", "healthForecastSha256")} | {
        "classificationSha256": receipt["classificationSha256"],
        "classifiedCompanies": sum(row["industry"] is not None for row in available.values())}


def weighted(rows, measure):
    return sum(row["weight"] * measure(row) for row in rows) / sum(row["weight"] for row in rows)


def decompose(groups, method):
    rows = [row for industry in groups.values() for row in industry]

    def error(row):
        return 100 * (row["forecasts"][method] - row["observed"]) / row["price"]

    level = weighted(rows, error)
    centers = {industry: weighted(members, error) for industry, members in groups.items()}
    between = weighted(rows, lambda row: (centers[row["industry"]] - level) ** 2)
    within = weighted(rows, lambda row: (error(row) - centers[row["industry"]]) ** 2)
    total = weighted(rows, lambda row: error(row) ** 2)
    assert math.isclose(total, level ** 2 + between + within, rel_tol=1e-11, abs_tol=1e-11)
    peers = [row for row in rows if len(groups[row["industry"]]) >= 2]
    within_peers = weighted(peers, lambda row: (error(row) - centers[row["industry"]]) ** 2) if peers else None
    return {"totalMsePp2": total, "formationLevelMsePp2": level ** 2, "betweenIndustryMsePp2": between,
            "withinIndustryMsePp2": within, "withinIndustryPeerMsePp2": within_peers}


def score_formation(rows, industries):
    groups = {}
    matched = [row for row in rows if row["observed"] is not None]
    for row in matched:
        industry = industries[row["securityId"]]["industry"]
        if industry is not None:
            groups.setdefault(industry, []).append(row | {"industry": industry})
    return {"eligible": len(rows), "matched": len(matched), "classified": sum(len(members) for members in groups.values()),
            "comparableIndustryPeers": sum(len(members) for members in groups.values() if len(members) >= 2),
            "classifiedCapitalShare": sum(row["weight"] for members in groups.values() for row in members)
            / sum(row["weight"] for row in rows) if rows else None,
            "industries": {name: len(members) for name, members in groups.items()},
            "models": {method: decompose(groups, method) for method in METHODS} if groups else {}}


def pool(formations):
    usable = [report["models"] for report in formations.values() if report["models"]]
    models = {}
    for method in METHODS:
        components = {}
        for key in usable[0][method] if usable else ():
            values = [report[method][key] for report in usable if report[method][key] is not None]
            components[key.replace("MsePp2", "RmsePp")] = math.sqrt(fmean(values)) if values else None
        models[method] = components
    return {"formations": len(usable), "classified": sum(report["classified"] for report in formations.values()),
            "comparableIndustryPeers": sum(report["comparableIndustryPeers"] for report in formations.values()),
            "averageErrors": models}


def development(growth_path, margin_path, outcomes):
    _, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    paths = ((growth_path, "growth-scenarios"), (margin_path, "incremental-margin"))
    books = []
    for path, method in paths:
        receipt = inputs[f"fair-value-{method}-receipt.json"]
        book = pinned(path, receipt["objects"]["forecasts.json"])
        assert book["registrationSha256"] == receipt["registrationSha256"]
        books.append(book)
    health = inputs["fair-value-recover-balance-forward-registration.json"]["forecastSha256"]
    assert all(book["healthForecastSha256"] == health for book in books)
    scenarios, margins = (GROWTH["TRIAL"]["development_windows"](book, sample, outcomes) for book in books)
    assert scenarios.keys() == margins.keys()
    result = {}
    for horizon, windows in scenarios.items():
        assert windows.keys() == margins[horizon].keys()
        reports = {}
        for day, rows in windows.items():
            pair = CHALLENGERS["paired_challengers"](rows, margins[horizon][day])
            industries, _ = checked_classifications(CLASSIFICATIONS, pair, day)
            reports[day] = score_formation(pair, industries)
        result[str(horizon)] = {"byFormation": reports, **pool(reports)}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "horizons": result}


def forward_preflight(recovered, reg):
    rules, _ = plan()
    assert datetime.fromisoformat(rules["registeredAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
    _, views, source = recovered
    industries, proof = checked_classifications(CLASSIFICATIONS, views["recoveredHealth"], reg["formation"])
    assert proof["healthForecastSha256"] == source["forecastSha256"]
    return industries, proof


def forward(recovered, scenarios, margins, prices, ratio, reg, horizon):
    _, scenario_views, _ = scenarios
    _, margin_views, _ = margins
    prepare = ATTRIBUTION["prepared_outcomes"]
    growth, margin = (prepare(views["recoveredHealth"], prices, ratio, horizon) for views in (scenario_views, margin_views))
    pair = CHALLENGERS["paired_challengers"](growth, margin)
    industries, proof = forward_preflight(recovered, reg)
    return proof | score_formation(pair, industries)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    freeze = modes.add_parser("freeze")
    freeze.add_argument("formations", type=Path)
    freeze.add_argument("health", type=Path)
    score = modes.add_parser("score")
    for name in ("growth_forecasts", "margin_forecasts", "outcomes"):
        score.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.mode == "freeze":
        formatter = runpy.run_path(str(HERE / "valuation-research-company-decision.py"))["snapshot_json"]
        print(formatter(freeze_classifications(args.formations, args.health)))
    else:
        print(json.dumps(development(args.growth_forecasts, args.margin_forecasts, args.outcomes),
                         indent=2, sort_keys=True, allow_nan=False))
