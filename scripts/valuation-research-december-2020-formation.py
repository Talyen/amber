"""Reconstruct a registered large-company formation with the frozen forecast."""

import argparse
from datetime import date, datetime
import json
from pathlib import Path
import re
import runpy
from xml.etree import ElementTree
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRY = RESEARCH / "fair-value-december-2020-forward-review-registration.json"
OPERATING = runpy.run_path(str(ROOT / "scripts/valuation-research-operating-per-share.py"))
PRICED = OPERATING["PRICED"]
FUND = runpy.run_path(str(ROOT / "scripts/valuation-research-september-2021-formation.py"))
MODEL = RESEARCH / "fair-value-operating-per-share-registration.json"
READ, HASH = OPERATING["READ"], OPERATING["HASH"]
SHARES = OPERATING["SHARES_TAG"]
GENERIC = ("OperatingIncomeLoss", "NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic")


def latest_original(row, header_path, source, effective):
    submitted = row["filing"]
    text = header_path.read_text()
    def field(name, pattern):
        result = re.search(rf"{name}:\s*({pattern})", text)
        assert result, (header_path, name)
        return result[1]
    assert field("ACCESSION NUMBER", r"[\d-]+") == submitted["adsh"]
    assert field("CENTRAL INDEX KEY", r"\d+").zfill(10) == row["issuerId"]
    assert field("CONFORMED SUBMISSION TYPE", r"10-[KQ]") == submitted["form"]
    accepted = datetime.strptime(submitted["accepted"], "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=ZoneInfo("America/New_York"))
    cutoff = datetime.fromisoformat(effective + "T16:00:00").replace(tzinfo=ZoneInfo("America/New_York"))
    filed = FUND["iso_date"](submitted["filed"])
    assert accepted <= cutoff and filed <= effective
    report_end = FUND["iso_date"](field("CONFORMED PERIOD OF REPORT", r"\d{8}"))
    assert abs((date.fromisoformat(report_end) - date.fromisoformat(FUND["iso_date"](submitted["period"]))).days) <= 15
    receipt = HASH(header_path.read_bytes())
    if "headerSha256" in row:
        assert receipt == row["headerSha256"]
    filing = {"accession": submitted["adsh"], "acceptedAt": accepted.isoformat(), "filed": filed,
              "form": submitted["form"], "periodEnd": report_end, "receiptSha256": receipt}
    assert all(item["accn"] == filing["accession"] for facts in source["facts"].values() for item in facts)
    period_durations = (70, 110) if filing["form"] == "10-Q" else (330, 400)
    def current(tag):
        lo, hi = period_durations
        values = {item["val"] for item in source["facts"].get(tag, []) if item.get("start") and item["end"] == report_end
                  and item["filed"] in {filed, accepted.date().isoformat()}
                  and lo <= (date.fromisoformat(report_end) - date.fromisoformat(item["start"])).days <= hi}
        return next(iter(values)) if len(values) == 1 else None
    def instant(tag):
        values = {item["val"] for item in source["facts"].get(tag, []) if not item.get("start")
                  and item["filed"] in {filed, accepted.date().isoformat()} and item["end"] == report_end}
        return next(iter(values)) if len(values) == 1 else 0
    route_info = {"sic": int(submitted["sic"]), "businessFacts": {}}
    assets = instant("Assets")
    funding, tag = max((instant(name), name) for name in FUND["FINANCE"])
    if assets > 0 and 0 < funding <= assets:
        route_info["businessFacts"]["financingExposure"] = {
            "accession": filing["accession"], "filedAt": filed, "periodEnd": report_end, "tags": [tag], "assetShare": funding / assets,
        }
    earnings = {k: v for k, v in source["facts"].items() if k.startswith(
        ("Revenue", "SalesRevenue", "RegulatedAndUnregulatedOperatingRevenue", "OperatingRevenue"))
        or k == "OperatingIncomeLoss"}
    facts = None
    if "OperatingIncomeLoss" in earnings:
        facts = FUND["POWER"]["comparable_facts"]({"facts": earnings}, filing, effective)
    sales = next((amount for key in earnings if key != GENERIC[0] and (amount := current(key)) is not None), None)
    net = next((amount for key in GENERIC[1:] if (amount := current(key)) is not None), None)
    return filing, facts, sales, net, current(GENERIC[0]), route_info


def freeze(directory, registry_path=REGISTRY):
    reg = READ(registry_path)
    formation = reg["formation"]
    history = RESEARCH / "history.json"
    assert HASH(history.read_bytes()) == reg["historySha256"]
    end = max(w["close"] for w in reg["outcomes"].values())
    for reservation in READ(history)["reservations"].values():
        if reservation["status"] != "spent":
            assert end < reservation["from"] or formation > reservation["through"]
    marks = {}
    for name, source in reg["formationFunds"].items():
        file = directory / name
        assert HASH(file.read_bytes()) == source["sha256"]
        marks[name] = FUND["FUND_MARKS"](file, formation, source["cik"])
    source_file = directory / "candidates.json"
    assert HASH(source_file.read_bytes()) == reg["formationEvidence"]["candidatesSha256"]
    candidates = READ(source_file)
    positions = sorted((p for candidate in candidates for p in candidate["positions"]), key=lambda p: p["rank"])
    assert [p["rank"] for p in positions] == list(range(1, reg["formationEvidence"]["securities"] + 1))
    holdings = []
    for item in ElementTree.parse(directory / "spy.xml").findall(".//{*}invstOrSec"):
        isin = item.find("{*}identifiers/{*}isin")
        if isin is not None and item.findtext("{*}assetCat") == "EC":
            holdings.append((float(item.findtext("{*}valUSD")), isin.get("value")))
    largest = sorted(holdings, reverse=True)[:len(positions)]
    assert sorted(largest) == sorted((p["valueUsd"], p["isin"]) for p in positions)
    candidates_input = []
    for candidate in candidates:
        issuer = candidate["issuerId"]
        facts_file = directory / "facts" / f"{issuer}.json"
        assert HASH(facts_file.read_bytes()) == candidate["factsSha256"]
        source = READ(facts_file)
        assert source["cik"] == issuer
        chosen = max(candidate["positions"], key=lambda r: r["valueUsd"])
        key = "ISIN:" + chosen["isin"]
        nominal = marks["spy.xml"][key]
        corroborated = marks["voo.xml"].get(key)
        row = {"issuerId": issuer, "ticker": chosen["ticker"], "securityId": key,
               "formationClose": float(nominal), "weight": sum(r["valueUsd"] for r in candidate["positions"]),
               "priceConfirmed": nominal == corroborated,
               "source": {"url": source["url"], "sha256": source["rawSha256"]}}
        original = latest_original(candidate, directory / "headers" / f"{issuer}.html", source, formation)
        candidates_input.append((row, original, source["facts"].get(SHARES, [])))
    routes = FUND["route_companies"]([company[1][-1] for company in candidates_input])
    model = READ(MODEL)
    original_power = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    assert HASH(MODEL.read_bytes()) == reg["controls"]["newForecastRegistrationSha256"]
    included, excluded = [], []
    for (row, (filing, facts, sales, net, income, _), shares), route in zip(candidates_input, routes, strict=True):
        row.update({"filing": filing, "route": route, "facts": facts})
        if not row["priceConfirmed"]:
            reason = "formation-price-unconfirmed"
        elif route["route"] != "operating":
            reason = "outside-operating-model"
        elif sales is None or net is None:
            reason = "formation-earnings-unavailable"
        elif min(sales, net) <= 0 or (income is not None and income <= 0):
            reason = "reported-formation-loss"
        else:
            reason = None
        if reason:
            excluded.append({**row, "reason": reason})
            continue
        row["signals"] = FUND["POWER"]["signals"](facts, original_power)
        row["shareEvidence"] = OPERATING["share_change"](row, shares, formation)
        included.append(row)
    prior_path = RESEARCH / "fair-value-priced-growth-score.json"
    new_path = RESEARCH / "fair-value-operating-per-share-score.json"
    assert HASH(prior_path.read_bytes()) == reg["controls"]["priorForecastScoreSha256"]
    assert HASH(new_path.read_bytes()) == reg["controls"]["newForecastScoreSha256"]
    book = forecast_formation(formation, included, model, READ(prior_path)["models"], READ(new_path)["assumptions"])
    return {"role": reg["role"], "registrationSha256": HASH(registry_path.read_bytes()), "formation": formation,
            "eligible": book, "excluded": excluded, "weightBasis": "Original SPY positions grouped by issuer."}


def forecast_formation(formation, included, model, old_settings, new_settings):
    center = FUND["POWER"]["weighted_center"]([{**row, "marketCap": row["weight"]} for row in included])
    fundamentals = PRICED["formation_rows"](included, center, "weight", model["minimumOperatingMargin"])
    cap = model["maximumAbsoluteLogShareGrowth"]
    def share_difference(row):
        return max(-cap, min(cap, row["shareEvidence"]["logShareGrowth"]))
    measured = [(share_difference(row), row["weight"]) for row in included if row["shareEvidence"]]
    share_center = PRICED["weighted_median"](measured)
    models = {"pricedGrowth": "growthHurdle", "revenueAndMargins": "earningsExpansion"}
    for row, features in zip(included, fundamentals, strict=True):
        assert row["issuerId"] == features["issuerId"]
        row["price"] = row["formationClose"]
        row["features"] = (features["relativeRevenueGrowth"], features["relativeMarginGrowth"],
                           features["logMultiplePremium"], share_difference(row) - share_center if row["shareEvidence"] else 0)
        row["variants"] = {}
        for name, modelName in models.items():
            setting = old_settings[modelName]
            terms = PRICED["Terms"](*(setting[key] for key in PRICED["Terms"]._fields))
            row["variants"][name] = {
                str(h): row["price"] * (1 + setting["assumedAnnualGrowth"]) ** h *
                PRICED["factor"](features, h, terms, setting["approach"])
                for h in model["horizons"]
            }
    return OPERATING["forecast_book"]({formation: included}, new_settings, model)[formation]


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("formation_directory", type=Path)
    cli.add_argument("--registration", type=Path, default=REGISTRY)
    args = cli.parse_args()
    result = freeze(args.formation_directory, args.registration)
    print(json.dumps(result, indent=2))
