"""Test replacing the broad peer multiple with economically similar firms."""

import argparse
from datetime import datetime
import json
import math
from pathlib import Path
import runpy
import statistics

BASE = runpy.run_path(str(Path(__file__).with_name("valuation-research-dcf-earnings-base.py")))
RESEARCH, READ, HASH, V, D, CURRENT = (BASE[k] for k in ("RESEARCH", "READ", "HASH", "V", "D", "CURRENT"))
REGISTER = RESEARCH / "fair-value-economic-peers-registration.json"
COVERAGE = RESEARCH / "fair-value-economic-peers-coverage-registration.json"
RECEIPT = RESEARCH / "fair-value-economic-peers-receipt.json"
PRIMARY = V["PRIMARY"]
PEER_STRESS = "economicPeersCompressed"


def peer_label(count):
    return f"economicPeers{count}"


def registration(extended_coverage):
    rules = READ(REGISTER)
    for name, expected in rules["inputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == expected, name
    if not extended_coverage:
        return rules, HASH(REGISTER.read_bytes())
    extension = READ(COVERAGE)
    assert extension["baseRegistrationSha256"] == HASH(REGISTER.read_bytes())
    assert extension["minimumPeerBook"] == max(rules["peerCounts"]) + 1
    return rules | {k: extension[k] for k in ("role", "minimumPeerBook")}, HASH(COVERAGE.read_bytes())


def percentile_ranks(values):
    ordered = sorted(values.values())
    ranks = {}
    for index, value in enumerate(ordered):
        ranks.setdefault(value, []).append(index)
    return {key: statistics.fmean(ranks[value]) / (len(ordered) - 1) for key, value in values.items()}


def peer_book(book, facts, rules):
    prospects = {}
    multiples = {}
    for row in book["rows"]:
        cik = row["issuerId"]
        source = facts[cik]
        current = source["facts"]["current"] if source.get("facts") else None
        if not row["currentMultiple"] or not current or min(current["revenue"], current["operatingIncome"]) <= 0:
            continue
        prospects[cik] = (row["signals"]["revenueGrowth"], current["operatingIncome"] / current["revenue"], row["weight"])
        multiples[cik] = row["currentMultiple"]
    if len(prospects) < rules["minimumPeerBook"] or book["medianMultiple"] is None:
        return {}
    ranks = [percentile_ranks({cik: values[i] for cik, values in prospects.items()}) for i in range(3)]
    results = {}
    for cik in prospects:
        distances = sorted((round(sum(abs(rank[cik] - rank[key]) for rank in ranks), 12), key)
                           for key in prospects if key != cik)
        groups = {}
        for count in rules["peerCounts"]:
            nearest = [key for distance, key in distances if distance <= distances[count - 1][0]]
            groups[peer_label(count)] = {"multiple": statistics.median(multiples[key] for key in nearest), "peers": nearest}
        results[cik] = {"broadMultiple": book["medianMultiple"], "features": prospects[cik], "groups": groups}
    return results


def forecasts(row, eligible, peers, rules, model):
    methods = (*map(peer_label, rules["peerCounts"]), PEER_STRESS)
    targets = {}
    detail = {}
    for h in map(str, BASE["HORIZONS"]):
        old = row["forecasts"][h]
        estimates = {k: old[k] for k in BASE["CONTROLS"]} | dict.fromkeys(methods)
        if peers and old[PRIMARY] is not None:
            share_multiple = row["currentMultiple"]
            weight = model["medianMultipleLogWeight"]
            broad = share_multiple * (peers["broadMultiple"] / share_multiple) ** weight
            eps = old["earningsGrowth"] / share_multiple
            assert math.isclose(old[PRIMARY], eps * broad, rel_tol=1e-12)
            exit_multiples = {k: share_multiple * (a["multiple"] / share_multiple) ** weight
                              for k, a in peers["groups"].items()}
            exit_multiples[PEER_STRESS] = exit_multiples[methods[0]] * rules["compressedMultipleFactor"]
            estimates.update({k: eps * v for k, v in exit_multiples.items()})
            detail[h] = {"operatingEps": eps, "broadExitMultiple": broad, "exitMultiples": exit_multiples}
        targets[h] = estimates
    return {k: row[k] for k in ("ticker", "issuerId", "securityId", "price", "weight")} | {
        "qualifiedHealthyGrowth": eligible, "peerEvidence": peers, "operatingProjections": detail, "forecasts": targets}


def historical(directory, cash, facts, trailing_file, rules, registration_hash):
    receipt = READ(RESEARCH / "fair-value-trailing-earnings-receipt.json")
    assert HASH(trailing_file.read_bytes()) == receipt["objects"]["forecast.json"]
    prior = READ(trailing_file)["cohorts"]
    model = READ(V["ECONOMICS"]["REGISTER"])
    cohorts = {}
    for day, book, sources, _ in V["prepare_formations"](directory, cash, facts, READ(V["REGISTRATION"])):
        peers = peer_book(book, sources, rules)
        projected = []
        for row, known in zip(book["rows"], prior[day]["rows"], strict=True):
            assert all(row[k] == known[k] for k in ("issuerId", "price", "securityId", "weight"))
            assert row["forecasts"]["5"][PRIMARY] == known["forecasts"]["5"][BASE["T"]["ORIGINAL"]]
            projected.append(forecasts(row, known["qualifiedHealthyGrowth"], peers.get(row["issuerId"]), rules, model))
        cohorts[day] = projected
    return {"registrationSha256": registration_hash, "cohorts": cohorts}


def current(screen_file, inputs, exhibits, company_book, rules, registration_hash):
    screen_score = READ(RESEARCH / D["SUMMARY"])
    assert HASH(screen_file.read_bytes()) == screen_score["archivedObjects"]["final-screen.json"]
    decision = READ(RESEARCH / "fair-value-company-decision-receipt.json")
    assert HASH(company_book.read_bytes()) == decision["objects"]["company-decisions-2026-11-30.json"]
    screen = READ(screen_file)
    decisions = READ(company_book)
    model = READ(V["ECONOMICS"]["REGISTER"])
    reports = {r["issuerId"]: D["build_release"](r, screen, inputs, exhibits) for r in READ(D["REGISTER"])["reports"]}
    expanded = CURRENT["run"](inputs, inputs / "pins/class-ledger.json", inputs / "pins/spy-sponsor-daily.xlsx", earnings_releases=reports)
    current_rows = screen["book"]["rows"]
    supplemental_rows = expanded["book"]["rows"]
    listed = {r["issuerId"]: r for r in decisions["companies"]}
    paired = []
    for book, rows in ((screen["book"], current_rows),
                       (expanded["book"], [r for r in supplemental_rows if r["filing"]["form"] == "8-K"])):
        peers = peer_book(book, {r["issuerId"]: r for r in book["rows"]}, rules)
        for row in rows:
            cik = row["issuerId"]
            evidence = listed[cik]
            assert row["price"] == evidence["formationPrice"]
            assert row["forecasts"]["5"][PRIMARY] == evidence["horizons"]["5"]["forecasts"][PRIMARY]["horizonPrice"]
            paired.append({**forecasts(row, evidence["healthyGrowth"], peers.get(cik), rules, model),
                           "sourceTier": evidence.get("sourceTier", "original-periodic-filing")})
    assert len(paired) == len(listed)
    return {"registrationSha256": registration_hash, "formation": screen["formation"], "rows": paired,
            "watchlist": decisions["watchlist"], "priorityReview": decisions["priorityReview"]}


def upcoming(book, rules):
    source = READ(RESEARCH / "fair-value-december-2021-forward-review-freeze.json")
    day = source["formation"]
    horizon = source["upcomingValidation"]["horizon"]
    rows = [row for row in book["cohorts"][day] if row["qualifiedHealthyGrowth"]]
    benchmark = READ(V["CALLS"]["REGISTRATION"])
    rates = benchmark["benchmarkRates"]
    methods = (PRIMARY, *map(peer_label, rules["peerCounts"]), PEER_STRESS)
    flags = {}
    for rate in rates:
        hurdle = (1 + rate) ** horizon / (1 - benchmark["minimumDiscount"])
        flags[str(rate)] = {m: [r["ticker"] for r in rows if (r["forecasts"][str(horizon)][m] or 0) >= r["price"] * hurdle]
                            for m in methods}
    return {"formation": day, "horizon": horizon, "scheduledCloseUtc": source["upcomingValidation"]["scheduledCloseUtc"],
            "originalForecastSha256": source["objects"]["forecast.json"], "eligible": len(rows), "calls": flags}


def forward(path, day, horizon, terminal, original_sha, baseline, marks, market_file, market_source):
    receipt = READ(RECEIPT)
    key = receipt["forward"]
    close = datetime.fromisoformat(key["scheduledCloseUtc"])
    assert (day, horizon, terminal, original_sha) == (key["formation"], key["horizon"], close.date().isoformat(),
                                                      key["originalForecastSha256"])
    assert datetime.fromisoformat(receipt["coverageFrozenAtUtc"]) <= datetime.fromisoformat(receipt["forwardRegisteredAtUtc"])
    assert datetime.fromisoformat(receipt["forwardRegisteredAtUtc"]) < close < datetime.now(close.tzinfo)
    pin = receipt["objects"]["coverage-forecast.json"]
    assert HASH(path.read_bytes()) == pin
    book = READ(path)
    rules, registration_hash = registration(True)
    assert book["registrationSha256"] == registration_hash and upcoming(book, rules) == key
    roster = book["cohorts"][day]
    V["NORMAL"]["verify_roster"](roster, baseline, horizon)
    rows = [{**r, "actual": marks[r["ticker"]]} for r in roster if r["qualifiedHealthyGrowth"]]
    ratio = V["forward_market_factor"](market_file, market_source, day, terminal)
    methods = (*map(peer_label, rules["peerCounts"]), PEER_STRESS)
    return {"forecastSha256": pin, "horizon": horizon, "terminal": terminal, "registeredCalls": key["calls"],
            "comparisons": BASE["compare"](rows, horizon, ratio, PRIMARY, methods)}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--extended-coverage", action="store_true")
    sub = cli.add_subparsers(dest="command", required=True)
    for mode, arguments in (("freeze", ("directory", "cash", "facts", "trailing")),
                            ("current", ("screen", "inputs", "exhibits", "company_book"))):
        command = sub.add_parser(mode)
        for name in arguments:
            command.add_argument(name, type=Path)
    command = sub.add_parser("score")
    command.add_argument("forecast", type=Path)
    command.add_argument("sha")
    command.add_argument("directory", type=Path)
    command.add_argument("index", type=Path)
    a = cli.parse_args()
    rules, registration_hash = registration(a.extended_coverage)
    if a.command == "freeze":
        result = historical(a.directory, a.cash, a.facts, a.trailing, rules, registration_hash)
    elif a.command == "current":
        result = current(a.screen, a.inputs, a.exhibits, a.company_book, rules, registration_hash)
    else:
        assert HASH(a.forecast.read_bytes()) == a.sha
        book = READ(a.forecast)
        assert book["registrationSha256"] == registration_hash
        methods = (*map(peer_label, rules["peerCounts"]), PEER_STRESS)
        result = {"role": rules["role"], "registrationSha256": book["registrationSha256"], "forecastSha256": a.sha,
                  **BASE["score_windows"](book["cohorts"], a.directory, a.index, PRIMARY, methods)}
    print(json.dumps(result, indent=2))
