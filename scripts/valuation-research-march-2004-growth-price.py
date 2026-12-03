"""Replay the unchanged growth-price formula on the March 2004 filing roster."""

import argparse
from datetime import date, datetime
import json
import math
from pathlib import Path
import runpy
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTER = RESEARCH / "fair-value-march-2004-growth-price-registration.json"
BASE = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-endpoint.py")))
OLD = runpy.run_path(str(Path(__file__).with_name("valuation-research-september-2003-five-year.py")))
READ, HASH = BASE["READ"], BASE["HASH"]
ECONOMICS = BASE["V"]["ECONOMICS"]
INTERIM = BASE["INTERIM"]
NYSE = ZoneInfo("America/New_York")
NAMES = ("fixed8", "fixed10", "earningsGrowth", "growthAtReasonablePrice")
SHARE_TYPES = ("reportedDiluted", "reportedSharesWithFallback")
SPLITS = {"PG": ("2004-06-21", 2), "EBAY": ("2005-02-17", 2), "BBY": ("2005-08-04", 1.5),
          "GD": ("2006-03-27", 2), "ITW": ("2006-05-26", 2), "OMC": ("2007-06-26", 2)}
NONCASH = {"ABT": "Hospira spinoff", "VZ": "Verizon spinoffs", "KMB": "Neenah Paper spinoff"}
FUND_NAME_ALIASES = {"KO": ("thecocacolaco", "cocacolaco"), "PG": ("theproctergambleco", "proctergambleco"),
                     "UPS": ("unitedparcelserviceincb", "unitedparcelserviceincclassbshares"),
                     "FDX": ("fedexcorp", "fedexcorporation"), "MCD": ("mcdonaldscorp", "mcdonaldscorporation")}


def series(path, cutoff=None):
    raw = READ(path)["chart"]["result"]
    chart, = raw
    assert chart["meta"]["symbol"] == path.stem and chart["meta"]["currency"] == "USD"
    def day(stamp):
        return datetime.fromtimestamp(stamp, NYSE).date().isoformat()

    quote, = chart["indicators"]["quote"]
    marks = {day(t): p for t, p, v in zip(chart["timestamp"], quote["close"], quote["volume"], strict=True)
             if p and p > 0 and v and v > 0 and (cutoff is None or day(t) <= cutoff)}
    actions = {day(r["date"]): r["numerator"] / r["denominator"]
               for r in chart.get("events", {}).get("splits", {}).values() if cutoff is None or day(r["date"]) <= cutoff}
    return marks, actions


def shares_for(row, statement):
    assert statement["filedAt"] == row["filed"] and statement["filing"] == row["url"]
    assert date.fromisoformat(statement["period"]).isoformat() == row["period"]
    year = date.fromisoformat(row["period"]).year
    shares = statement["shares"]
    if shares is not None and {year, year - 1} <= set(shares["years"]):
        values = shares["entries"]["dilutedShares"]["reportedUnits"]
        current, prior = (float(values[shares["years"].index(y)]) * shares["unit"] for y in (year, year - 1))
        if min(current, prior) > 0:
            return {"current": current, "prior": prior, "basis": "reported-diluted", "evidence": shares}
    issued = statement["coverIssuedCommonShares"]
    if issued and issued > 0:
        return {"current": issued, "prior": issued, "basis": "unchanged-issued-common"}
    return None


def snapshot(chart_directory, mapping_file):
    rules = READ(REGISTER)
    mapping = READ(mapping_file)
    records = {}
    urls = READ(chart_directory / "urls.json")
    for item in mapping.values():
        ticker = item["ticker"]
        if ticker is None or ticker not in urls:
            continue
        path = chart_directory / (ticker + ".json")
        marks, actions = series(path, rules["formation"])
        records[ticker] = {"dateRange": rules["formation"], "firstQuote": marks.get(rules["holdingAnchor"]),
                           "formationQuote": marks.get(rules["formation"]), "splitDates": actions,
                           "chartSourceSha256": HASH(path.read_bytes()), "url": urls[ticker]}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "mappingSha256": HASH(mapping_file.read_bytes()), "charts": records}


def forecast(formation_file, mapping_file, snapshot_file):
    rules = READ(REGISTER)
    receipt = READ(RESEARCH / "fair-value-era-trained-earnings-receipt.json")
    assert HASH(formation_file.read_bytes()) == receipt["objects"]["training/formation.json"]
    packet = READ(formation_file)
    mapping = READ(mapping_file)
    market = READ(snapshot_file)
    assert market["registrationSha256"] == HASH(REGISTER.read_bytes())
    assert market["mappingSha256"] == HASH(mapping_file.read_bytes())
    day = rules["formation"]
    assert day == packet["formation"]
    assert max(rules["endpoints"].values()) < READ(RESEARCH / "history.json")["reservations"]["earlier-large-cap"]["from"]
    input_rows, omitted = [], []
    for row in packet["rows"]:
        if row["reason"] is not None:
            continue
        evidence = mapping[row["cik"]]
        ticker = evidence["ticker"]
        quotes = market["charts"].get(ticker)
        count = shares_for(row, evidence["statements"])
        if not quotes or not quotes["firstQuote"] or not quotes["formationQuote"] or not count:
            omitted.append({"ticker": ticker, "name": row["name"], "issuerId": row["cik"], "weight": row["weight"],
                            "reason": "incomplete-formation-mark-or-share-count"})
            continue
        stale = (date.fromisoformat(day) - date.fromisoformat(row["period"])).days > rules["annualFilingMaxAgeDays"]
        if stale or any(min(row["filed"], rules["holdingAnchor"]) < event <= day for event in quotes["splitDates"]):
            omitted.append({"ticker": ticker, "name": row["name"], "issuerId": row["cik"], "weight": row["weight"],
                            "reason": "stale-filing-or-preformation-share-change"})
            continue
        observed = quotes["formationQuote"] * evidence["secFundPrice"] / quotes["firstQuote"]
        stock_marks = evidence["archivedFormationQuotes"]
        valid = []
        for name, value in stock_marks.items():
            origin, form = value["fundAnchor"], value["formation"]
            if form and origin and abs(origin - evidence["secFundPrice"]) < 0.015:
                valid.append((name, form))
        if valid and any(abs(value / observed - 1) > rules["maxPriceRatioDiscrepancy"] for _, value in valid):
            omitted.append({"ticker": ticker, "name": row["name"], "issuerId": row["cik"], "weight": row["weight"],
                            "reason": "conflicting-dated-formation-mark"})
            continue
        price = round(valid[0][1] if valid else observed, 2)
        sources = {key: {**row[key], "days": 365.2425} for key in ("current", "prior")}
        input_rows.append({"ticker": ticker, "issuerId": row["cik"], "name": row["name"], "price": price, "weight": row["weight"],
                           "shareEvidence": count, "entryEvidence": {**quotes, "archived": dict(valid)},
                           "source": {"facts": sources, "signals": None}})
    settings = READ(ECONOMICS["REGISTER"])
    groups = {}
    for label in SHARE_TYPES:
        members = [row for row in input_rows if label == "reportedSharesWithFallback" or row["shareEvidence"]["basis"] == "reported-diluted"]
        sources = {r["issuerId"]: r["source"] for r in members}
        cash = {r["issuerId"]: {str(h): {"normalizedOwnerCash": None} for h in settings["horizons"]} for r in members}
        baseline = [{**r, "forecasts": {str(h): {"fixed8": r["price"] * 1.08**h, "fixed10": r["price"] * 1.1**h,
                                               "upsideProtected": r["price"] * 1.1**h} for h in settings["horizons"]}}
                    for r in members]
        assert len(members) >= 8, (label, len(members))
        priced = ECONOMICS["forecast_formation"](day, baseline, sources, cash, {}, settings)
        groups[label] = {"medianMultiple": priced["medianMultiple"],
                         "rows": [{k: r[k] for k in ("ticker", "issuerId", "name", "price", "weight", "shareEvidence", "entryEvidence",
                                                    "currentMultiple", "observedOperatingLogGrowth")} |
                                  {"forecasts": {h: {name: terms[name] for name in NAMES} for h, terms in r["forecasts"].items()}}
                                  for r in priced["rows"]]}
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()),
            "formationSha256": HASH(formation_file.read_bytes()), "mappingSha256": HASH(mapping_file.read_bytes()),
            "marketSnapshotSha256": HASH(snapshot_file.read_bytes()), "modelSha256": HASH(ECONOMICS["REGISTER"].read_bytes()),
            "formation": day, "groups": groups, "omitted": omitted}


def reconciled_mark(row, charts, archive, fund, end, settings):
    ticker, start = row["ticker"], settings["formation"]
    if ticker in NONCASH:
        return None, NONCASH[ticker], False
    path = charts / (ticker + ".json")
    assert HASH(path.read_bytes()) == row["entryEvidence"]["chartSourceSha256"]
    marks, dates = series(path)
    if end not in marks:
        return None, "Original stock lacks a terminal daily mark.", False
    relevant = {d: ratio for d, ratio in dates.items() if start < d <= end}
    action = SPLITS.get(ticker)
    expected = {action[0]: action[1]} if action and start < action[0] <= end else {}
    if relevant != expected:
        return None, "Unreconciled corporate action in the daily series.", False

    price = row["price"]
    adjustment = math.prod(relevant.values())
    terminal = price * marks[end] / marks[start]
    old_marks = archive.get(row["issuerId"], {})
    confirmed = {}
    for name, values in old_marks.items():
        initial, final = values.get(start), values.get(end)
        if not initial or not final or abs(initial - price) > max(0.02, 0.001 * price):
            continue
        if abs(final * adjustment / terminal - 1) <= settings["maxPriceRatioDiscrepancy"]:
            confirmed[name] = final * adjustment
    if confirmed and max(confirmed.values()) / min(confirmed.values()) - 1 <= settings["maxPriceRatioDiscrepancy"]:
        return round(next(iter(confirmed.values())), 2), "Same-day archive and dated daily series agree.", True

    reference = settings["priceCheck"]
    nominal_before = OLD["FORMATION"]["name_key"](row["name"])
    aliases = FUND_NAME_ALIASES.get(ticker, (nominal_before,))
    quotes = [next((table[name] for name in aliases if name in table), None) for table in fund]
    checkpoint_splits = {d: ratio for d, ratio in dates.items() if start < d <= reference}
    eligible_split = {action[0]: action[1]} if action and start < action[0] <= reference else {}
    if reference in marks and checkpoint_splits == eligible_split and all(quotes) and quotes[0] == quotes[1]:
        fund_basis = float(quotes[0]) * math.prod(checkpoint_splits.values())
        chart_basis = price * marks[reference] / marks[start]
        if abs(fund_basis / chart_basis - 1) <= settings["maxPriceRatioDiscrepancy"]:
            return round(terminal, 2), "Daily series also matches the two September 2008 fund marks.", False
    return None, "No corroborating marks on the original share scale.", False


def evaluate(forecast_file, forecast_sha, charts, outcomes, source_archive):
    rules = READ(REGISTER)
    assert HASH(forecast_file.read_bytes()) == forecast_sha
    book = READ(forecast_file)
    assert book["registrationSha256"] == HASH(REGISTER.read_bytes())
    call_rules = READ(BASE["V"]["CALLS"]["REGISTRATION"])
    prior_funds = READ(RESEARCH / "fair-value-september-2003-five-year-scorecard.json")["sources"]
    funds = []
    for name in READ(OLD["REGISTRATION"])["funds"]:
        path = outcomes / name
        assert HASH(path.read_bytes()) == prior_funds[name]["sha256"]
        funds.append(OLD["fund_marks"](path))
    marks = READ(outcomes / "historical-marks.json")
    notice_sources = READ(outcomes / "notices.json")
    for ticker, source in notice_sources.items():
        path = outcomes / (ticker + ".htm")
        INTERIM["verify_notice"](path, *source["tokens"])
        source["sha256"] = HASH(path.read_bytes())
    assert set(SPLITS) | set(NONCASH) == set(notice_sources)
    index_source = READ(RESEARCH / "fair-value-market-anchor-registration.json")["marketSources"]["^GSPC.json"]
    index_file = outcomes / "^GSPC.json"
    assert HASH(index_file.read_bytes()) == index_source["sha256"]
    index, _ = INTERIM["CHART"]["chart_data"](index_file)

    def compare(rows, h, realized):
        threshold = 1 - call_rules["minimumDiscount"]
        hurdles = {"fixed10": 1.1**h / threshold, "market": realized, "25PctAheadOfMarket": realized / threshold}
        result = {}
        for outcome, hurdle in hurdles.items():
            wins = {r["ticker"] for r in rows if r["actual"] is not None and r["actual"] >= r["price"] * hurdle}
            for model in NAMES[2:]:
                called = [r for r in rows if r["forecasts"][model] >= r["price"] * hurdles["fixed10"]]
                resolved = [r for r in called if r["actual"] is not None]
                hits = [r["ticker"] for r in resolved if r["ticker"] in wins]
                result.setdefault(outcome, {})[model] = {"calls": [r["ticker"] for r in called], "matchedCalls": len(resolved),
                                                        "hits": hits, "winners": len(wins), "missedWinners": len(wins) - len(hits)}
        return result

    windows = []
    for h, end in rules["endpoints"].items():
        ratio = index[end] / index[book["formation"]]
        for label, group in book["groups"].items():
            rows = []
            for row in group["rows"]:
                actual, reason, direct = reconciled_mark(row, charts, marks, funds, end, rules)
                estimates = row["forecasts"][h]
                errors = {k: 100 * (value - actual) / row["price"] for k, value in estimates.items()} if actual is not None else None
                rows.append({k: row[k] for k in ("ticker", "issuerId", "name", "price", "weight")} |
                            {"actual": actual, "source": reason, "sameDayCorroboration": direct, "forecasts": estimates, "errors": errors})
            measured = [r for r in rows if r["actual"] is not None]
            known = [r for r in measured if r["sameDayCorroboration"]]
            largest = max(measured, key=lambda r: r["weight"])["ticker"] if measured else None
            weights = sum(r["weight"] for r in rows)
            missing = [r for r in rows if r["actual"] is None]
            bounds = {}
            for name in NAMES[1:]:
                difference = sum(r["weight"] * (abs(r["errors"][name]) - abs(r["errors"]["fixed8"])) for r in measured)
                uncertainty = sum(r["weight"] * 100 * abs(r["forecasts"][name] - r["forecasts"]["fixed8"]) / r["price"] for r in missing)
                bounds[name] = [(difference - uncertainty) / weights, (difference + uncertainty) / weights]
            summary = INTERIM["SUMMARY"]
            windows.append({"sample": label, "horizon": int(h), "terminal": end, "marketPriceReturn": ratio - 1,
                            "eligible": len(rows), "matched": len(measured), "matchedEligibleWeightShare": sum(r["weight"] for r in measured) / weights,
                            "primary": summary(measured) if measured else None, "largestMatchedTicker": largest,
                            "withoutLargest": summary([r for r in measured if r["ticker"] != largest]) if len(measured) > 1 else None,
                            "sameDayCorroborated": summary(known) if known else None, "differenceFromFixed8BoundsPp": bounds,
                            "calls": compare(rows, int(h), ratio), "rows": rows})
    return {"role": rules["role"], "registrationSha256": book["registrationSha256"], "forecastSha256": forecast_sha,
            "sourceArchiveSha256": source_archive, "formation": book["formation"], "windows": windows,
            "marketBenchmark": index_source, "notices": notice_sources,
            "fundChecks": {name: prior_funds[name] for name in READ(OLD["REGISTRATION"])["funds"]}}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command", required=True)
    scan = sub.add_parser("snapshot")
    scan.add_argument("charts", type=Path)
    scan.add_argument("mapping", type=Path)
    freeze = sub.add_parser("freeze")
    for arg in ("formation", "mapping", "snapshot"):
        freeze.add_argument(arg, type=Path)
    score = sub.add_parser("score")
    score.add_argument("forecast", type=Path)
    score.add_argument("forecast_sha")
    score.add_argument("charts", type=Path)
    score.add_argument("outcomes", type=Path)
    score.add_argument("archive_sha")
    a = cli.parse_args()
    if a.command == "snapshot":
        result = snapshot(a.charts, a.mapping)
    elif a.command == "freeze":
        result = forecast(a.formation, a.mapping, a.snapshot)
    else:
        result = evaluate(a.forecast, a.forecast_sha, a.charts, a.outcomes, a.archive_sha)
    print(json.dumps(result, indent=2))
