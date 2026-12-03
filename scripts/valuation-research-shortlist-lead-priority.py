"""Compare first-review picks within the frozen five-year capped-blend calls."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import runpy
from subprocess import check_output

HERE = Path(__file__).resolve().parent
TRIAGE = runpy.run_path(str(HERE / "valuation-research-shortlist-stress-triage.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
READ, RESEARCH, HASH, PINNED = (TRIAGE[key] for key in ("READ", "RESEARCH", "HASH", "pinned"))
REGISTER = RESEARCH / "fair-value-shortlist-lead-priority-registration.json"
LEAD, CAPPED, SIZE = "upsideProtected", "equalBlendCappedAt40Pct", "marketCapitalization"
METHODS = (LEAD, CAPPED, SIZE)


def pick(rows):
    limit = (len(rows) + 1) // 2
    return {method: RANKING["rank_names"](rows, method, SIZE, limit) for method in METHODS}


def compare(formations, rate, discount, *, omit_largest=False):
    cutoff = (1 + rate) ** 5 / (1 - discount)
    budget, called, eligible_gain = 0, 0, 0.0
    totals = {method: defaultdict(int) for method in METHODS}
    bounds = {method: [0, 0] for method in (CAPPED, SIZE)}
    dates = {}
    for group in formations:
        roster = group["rows"]
        if omit_largest:
            largest = min(roster, key=lambda row: (-row["weight"], row["id"]))
            roster = [row for row in roster if row is not largest]
        calls = [row | {"issuerId": row["id"], "price": 1} for row in roster if row["forecasts"][CAPPED] >= cutoff]
        selected = pick(calls)
        hurdle = group["indexRatio"] / (1 - discount)
        unknown = {row["id"] for row in calls if row["actual"] is None}
        winners = {row["id"] for row in calls if row["actual"] is not None and row["actual"] > hurdle}
        capital = sum(row["weight"] for row in roster)
        gains = {row["id"]: row["weight"] / capital * (row["actual"] - hurdle) for row in calls if row["id"] in winners}
        eligible_gain += sum(gains.values())
        budget += len(selected[LEAD])
        called += len(calls)
        for method, picks in selected.items():
            totals[method]["verifiedWinners"] += len(picks & winners)
            totals[method]["unresolvedPicks"] += len(picks & unknown)
            totals[method]["capitalWeightedGain"] += sum(gains.get(sid, 0.0) for sid in sorted(picks))
        for method in bounds:
            difference = TRIAGE["paired_hits"](selected[LEAD], selected[method], winners, unknown)
            bounds[method] = [old + change for old, change in zip(bounds[method], difference, strict=True)]
        dates[group["formation"]] = {"calls": len(calls), "picksPerMethod": len(selected[LEAD]),
                                     "verifiedWinnersAmongCalls": len(winners),
                                     "leadPicksDifferFrom": {method: len(selected[LEAD] - selected[method]) for method in bounds}}
    methods = {}
    for method, totals_for_method in totals.items():
        gain = totals_for_method.pop("capitalWeightedGain")
        methods[method] = dict(totals_for_method) | {"observedGainCapture": gain / eligible_gain if eligible_gain else None}
    return {"calls": called, "picksPerMethod": budget, "methods": methods,
            "leadWinnerDifferenceBounds": bounds, "dates": dates}


def dated(snapshot, book, rules):
    result = json.loads(check_output(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
                                      str(HERE / "valuation-research-company.ts"), "--snapshot", str(snapshot), "--shortlist", "--json"]))
    assert (book["formation"], book["benchmarkRates"][0], book["discount"]) == (
        result["formation"], result["annualReferenceRate"], result["minimumDiscount"])
    by_id = {row["securityId"]: row for row in book["companies"]}
    rows = []
    for published in result["companies"]:
        company = by_id[published["securityId"]]
        lead = company["horizons"]["5"]["forecasts"][LEAD]["horizonPrice"]
        capped = next(h for h in published["horizons"] if h["years"] == 5)["targetUsdPerShare"]
        rows.append({"issuerId": company["ticker"], "price": company["formationPrice"], "weight": company["marketCapitalizationProxy"],
                     "forecasts": {LEAD: lead, CAPPED: capped}})
    rankings = {}
    for floor in rules["capitalizationCutsUsd"]:
        qualified = [row for row in rows if row["weight"] >= floor]
        rankings[str(floor)] = {"eligible": len(qualified), "priorityTickers": {
            method: sorted(tickers) for method, tickers in pick(qualified).items()}}
    return {"formation": result["formation"], "snapshotSha256": result["snapshotSha256"], "rankings": rankings}


def run(pack_path):
    rules = READ(REGISTER)
    sources = {name: PINNED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    archive_digest = sources["fair-value-company-sweep-receipt.json"]["objects"]["panels.json"]
    pack = PINNED(pack_path, archive_digest)
    convention = sources["fair-value-undervaluation-registration.json"]
    rate, discount = convention["benchmarkRates"][0], convention["minimumDiscount"]
    history = {}
    for panel, floor in zip(("modernFiveYear", "modernFiveYearAbove50B"), rules["capitalizationCutsUsd"], strict=True):
        group = pack["panels"][panel]
        assert group["horizon"] == 5
        assert all(row["weight"] >= floor for period in group["formations"] for row in period["rows"])
        history[str(floor)] = compare(group["formations"], rate, discount) | {
            "withoutLargest": compare(group["formations"], rate, discount, omit_largest=True)}
    path = "company-decisions-2026-12-01-coverage-extension.json"
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "developmentPackSha256": archive_digest,
            "development": history, "datedIllustration": dated(RESEARCH / path, sources[path], rules)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pack", type=Path)
    print(json.dumps(run(parser.parse_args().pack), indent=2, sort_keys=True, allow_nan=False))
