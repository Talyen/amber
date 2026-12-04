"""Replay company forecasts on the expanded, already archived SPY formations."""

import argparse
from calendar import monthrange
from collections import Counter, defaultdict
import csv
from datetime import date, datetime
import gzip
import io
import json
import math
from pathlib import Path
import runpy
import statistics
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTER = RESEARCH / "fair-value-broad-operating-registration.json"
OPERATING = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-per-share.py")))
V = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-validation.py")))
READ, HASH, ECONOMICS, CURRENT, GARP = (V[k] for k in ("READ", "HASH", "ECONOMICS", "CURRENT", "PRIMARY"))
LEAD, BLEND = "upsideProtected", "leadAndGrowthAverage"
CORE = ("fixed8", "fixed10", "incumbentDcf", "anchoredDcf", LEAD, GARP, BLEND)
CAPS = (50_000_000_000, 100_000_000_000)
HORIZONS = (3, 5, 7)
TOTAL_BALANCE_TAGS = {"LiabilitiesCurrent", "LiabilitiesNoncurrent", "LiabilitiesAndStockholdersEquity",
                      "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", "StockholdersEquity",
                      "MinorityInterest"}


def registration():
    rules = READ(REGISTER)
    for name, expected in rules["regInputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == expected, name
    return rules


def json_lines(path, pin):
    raw = path.read_bytes()
    assert HASH(raw) == pin, path.name
    return {r["securityId"]: r for r in map(json.loads, raw.splitlines())}


def input_rows(directory, packet, rules):
    action_file = packet / "actions"
    raw = action_file.read_bytes()
    assert HASH(raw) == rules["originalActionSha256"]
    action_rows = json.loads(gzip.decompress(raw))["rows"]
    splits = {row["securityId"]: [action for action in row.get("fromDecision", {}).get("actions", [])
                                if action["type"] == "split" and action["securityId"] == row["securityId"]
                                and action["source"] and action["newPerOld"] > 0]
              for row in action_rows if row.get("terminalClassCorroborated") and not row.get("reason")}
    all_rows = {}
    for day, spec in rules["formations"].items():
        manifest_file = directory / spec["cohort"] / "manifest.json"
        assert HASH(manifest_file.read_bytes()) == spec["manifestSha256"]
        manifest = READ(manifest_file)
        assert manifest["decisionAt"][:10] == day
        decisions = json_lines(manifest_file.with_name("decisions.jsonl"), manifest["artifacts"]["decisions.jsonl"])
        evidence = json_lines(manifest_file.with_name("evidence.jsonl"), manifest["evidenceSha256"])
        forecast_path = packet / spec["forecast"]
        assert HASH(forecast_path.read_bytes()) == spec["forecastSha256"]
        frozen = READ(forecast_path)
        assert frozen["formation"][:10] == day
        rows = []
        for market in frozen["roster"]:
            security = market["securityId"]
            decision = decisions[security]
            original = evidence[security]
            filing = original["latest"]
            assert decision["route"] == "operating" and filing["accession"] == decision["latestFilingAccession"]
            assert decision["issuerId"] == market["issuerId"] == filing["cik"]
            assert decision["decisionPrice"] == market["formationClose"]
            assert datetime.fromisoformat(filing["acceptedAt"]) < datetime.fromisoformat(manifest["decisionAt"])
            assert filing.get("publishedAt", filing["filed"]) <= day
            effective = [a for a in splits.get(security, []) if filing["filed"] < a["session"] <= day]
            annuals = [a for a in original["annuals"] if a["fiscalYear"] != "TTM"]
            rows.append({**market, "price": market["formationClose"], "weight": market["marketCap"],
                         "formationShareFactor": math.prod(a["newPerOld"] for a in effective),
                         "filing": filing, "annuals": annuals[-3:]})
        assert len({r["issuerId"] for r in rows}) == len(rows)
        all_rows[day] = rows
    return all_rows


def extract(inputs, financials, rules, *, include_cover_facts=False):
    issuers = {row["filing"]["accession"] for group in inputs.values() for row in group}
    money = set(ECONOMICS["FLOW"]["sales"]) | {"OperatingIncomeLoss", "NetIncomeLoss"}
    balances = {tag for tags in ECONOMICS["VERIFIED_DEBT_TAGS"].values() for tag in tags} | TOTAL_BALANCE_TAGS
    if include_cover_facts:
        balances.add("Liabilities")
    shares = "WeightedAverageNumberOfDilutedSharesOutstanding"
    filings, facts = {}, defaultdict(list)
    for name, expected in rules["financialSources"].items():
        path = financials / name
        assert HASH(path.read_bytes()) == expected, name
        with ZipFile(path) as archive:
            with archive.open("sub.txt") as data:
                submissions = csv.DictReader(io.TextIOWrapper(data, encoding="utf-8", errors="replace"), delimiter="\t")
                members = {row["adsh"]: {k: row[k] for k in ("cik", "form", "period", "filed", "accepted")}
                           for row in submissions if row["adsh"] in issuers}
            assert not filings.keys() & members.keys()
            filings.update(members)
            if not members:
                continue
            with archive.open("num.txt") as stream:
                header = stream.readline().decode().strip().split("\t")
                columns = {field: header.index(field) for field in ("adsh", "tag", "version", "ddate", "qtrs", "uom", "segments", "coreg", "value")}
                accession, tag, version, period, duration, unit, segments, coreg, value = columns.values()
                targets = {key.encode(): key for key in members}
                for raw in stream:
                    key = targets.get(raw.split(b"\t", 1)[0])
                    if key is None:
                        continue
                    row = raw.rstrip(b"\r\n").decode("utf-8", errors="replace").split("\t")
                    if row[segments] or row[coreg] or not row[value]:
                        continue
                    match = row[tag]
                    if (include_cover_facts and match == "EntityCommonStockSharesOutstanding"
                            and row[unit] == "shares" and row[duration] == "0" and row[version].startswith("dei/")):
                        facts[key].append([match, row[period], 0, float(row[value])])
                    if not row[version].startswith("us-gaap/"):
                        continue
                    keep = ((match in money and row[unit] == "USD" and row[duration] in {"1", "4"}) or
                            (match in balances and row[unit] == "USD" and row[duration] == "0") or
                            (match == shares and row[unit] == "shares" and row[duration] in {"1", "4"}))
                    if keep:
                        facts[key].append([match, row[period], int(row[duration]), float(row[value])])
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "inputRows": inputs,
            "filings": filings, "facts": {key: sorted(facts[key]) for key in sorted(facts)}}


def sec_month(period):
    first_day = period.replace(day=1)
    current = period.replace(day=monthrange(period.year, period.month)[1])
    last = date.fromordinal(first_day.toordinal() - 1)
    return min((current, last), key=lambda day: abs(day - period)).strftime("%Y%m%d")


def comparable(row, raw, rules):
    filing = row["filing"]
    key = filing["accession"]
    header = raw["filings"].get(key)
    if header is None:
        return None, "original-filing-not-in-standard-source"
    if (header["cik"].zfill(10), header["form"], header["filed"]) != (
            row["issuerId"], filing["form"], filing["filed"].replace("-", "")):
        return None, "original-filing-metadata-discrepancy"
    active = date.fromisoformat(filing["periodEnd"])
    if sec_month(active) != sec_month(datetime.strptime(header["period"], "%Y%m%d").date()):
        return None, "fiscal-period-end-discrepancy"
    months = 1 if filing["form"] == "10-Q" else 4
    previous = active.replace(year=active.year - 1, day=min(active.day, monthrange(active.year - 1, active.month)[1]))
    dates = (sec_month(active), sec_month(previous))
    tags = defaultdict(set)
    for tag, period, duration, value in raw["facts"].get(key, []):
        tags[tag, period, duration].add(value)
    def numeric(tag, period, duration):
        values = tags.get((tag, period, duration), set())
        return next(iter(values)) if len(values) == 1 else None

    sales, revenue_tag = None, None
    for tag in ECONOMICS["FLOW"]["sales"]:
        pair = [numeric(tag, period, months) for period in dates]
        if all(value is not None and value > 0 for value in pair):
            sales, revenue_tag = pair, tag
            break
    earnings = [numeric("OperatingIncomeLoss", period, months) for period in dates]
    if sales is None or any(value is None for value in earnings):
        return None, "incomplete-comparable-sales-or-operating-income"
    shares = [numeric("WeightedAverageNumberOfDilutedSharesOutstanding", period, months) for period in dates]
    share_evidence = None
    if all(value is not None and value > 0 for value in shares):
        factor = row["formationShareFactor"]
        if 2 / 3 <= shares[0] * factor / (row["weight"] / row["price"]) <= 1.5:
            share_evidence = {"current": shares[0] * factor, "prior": shares[1] * factor,
                              "logShareGrowth": math.log(shares[0] / shares[1]), "splitFactor": factor}
    balance_tags = {tag for choices in ECONOMICS["VERIFIED_DEBT_TAGS"].values() for tag in choices} | TOTAL_BALANCE_TAGS | {"Liabilities"}
    amounts = {tag: value for tag in balance_tags if (value := numeric(tag, dates[0], 0)) is not None}
    liability_basis = "reported"
    if "Liabilities" not in amounts and {"LiabilitiesCurrent", "LiabilitiesNoncurrent"} <= amounts.keys():
        amounts["Liabilities"] = amounts["LiabilitiesCurrent"] + amounts["LiabilitiesNoncurrent"]
        liability_basis = "reported-current-plus-noncurrent"
    if "Liabilities" not in amounts and "Assets" in amounts and amounts["Assets"] == amounts.get("LiabilitiesAndStockholdersEquity"):
        equity = amounts.get("StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest")
        if equity is None and {"StockholdersEquity", "MinorityInterest"} <= amounts.keys():
            equity = amounts["StockholdersEquity"] + amounts["MinorityInterest"]
        if equity is not None and amounts["Assets"] >= equity:
            amounts["Liabilities"] = amounts["Assets"] - equity
            liability_basis = "reported-total-assets-less-total-equity"
    balances = {tag: {"units": {"USD": [{"val": value, "accn": key, "end": filing["periodEnd"], "filed": filing["filed"]}]}}
                for tag, value in amounts.items()}
    annuals = [{"op": (a.get("operatingIncome") or 0) * 1e6} for a in reversed(row["annuals"])]
    balance = ECONOMICS["verified_balance"](balances, {**filing, "end": filing["periodEnd"]})
    health = CURRENT["balance_sheet_health"]({**row, "annualRecords": annuals,
                                              "operatingEconomics": {"latestBalance": balance} if balance else None}, balances, rules)
    facts = {name: {"revenue": sales[i], "operatingIncome": earnings[i], "days": 365.2425 * months / 4}
             for i, name in enumerate(("current", "prior"))}
    return {"facts": facts, "health": health, "shareEvidence": share_evidence,
            "basis": {"accession": key, "revenueTag": revenue_tag, "fiscalMonths": dates, "qtrs": months,
                      "liabilities": liability_basis}}, None


def forecast(raw_file, raw_hash):
    assert HASH(raw_file.read_bytes()) == raw_hash
    raw = READ(raw_file)
    assert raw["registrationSha256"] == HASH(REGISTER.read_bytes())
    rules = registration()
    cohorts = forecast_cohorts(raw, rules)
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "financialInputSha256": raw_hash, "cohorts": cohorts}


def forecast_cohorts(raw, rules):
    config = READ(V["ECONOMICS"]["REGISTER"])
    operating = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    cohorts = {}
    for day, group in raw["inputRows"].items():
        roster, retained = [], []
        for row in group:
            chosen, reason = comparable(row, raw, config)
            if (date.fromisoformat(day) - date.fromisoformat(row["filing"]["periodEnd"])).days > rules["maximumFilingAgeDays"]:
                chosen, reason = None, "stale-original-filing"
            data = {k: row[k] for k in ("ticker", "issuerId", "securityId", "price", "weight", "formationClose")}
            if chosen is None:
                roster.append(data | {"eligible": False, "eligibleBeforeHealthScreen": False, "withheld": reason})
                continue
            inputs = chosen["facts"]
            profitable = min(p["operatingIncome"] for p in inputs.values()) > 0
            growing = inputs["current"]["revenue"] > inputs["prior"]["revenue"]
            comparable_grower = profitable and growing and chosen["shareEvidence"] is not None
            healthy = chosen["health"]["pass"]
            admitted = data | chosen | {"signals": OPERATING["PRICED"]["EARNINGS"]["signals"](inputs, operating),
                                        "eligibleBeforeHealthScreen": comparable_grower,
                                        "eligible": healthy and comparable_grower, "withheld": None}
            if not profitable:
                admitted["withheld"] = "nonpositive-comparable-operating-income"
            elif not growing:
                admitted["withheld"] = "no-comparable-revenue-growth"
            elif chosen["shareEvidence"] is None:
                admitted["withheld"] = "no-comparable-diluted-earnings-or-peer-basis"
            elif not healthy:
                admitted["withheld"] = chosen["health"]["status"]
            retained.append(admitted)
            roster.append(admitted)
        _, by_lead = OPERATING["forecast_operators"](retained, day, use_comparable_shares=True)
        by_source = {r["issuerId"]: {"facts": r["facts"], "signals": r["signals"]} for r in by_lead}
        cash = {r["issuerId"]: {str(h): {"normalizedOwnerCash": None} for h in HORIZONS} for r in by_lead}
        growth = ECONOMICS["forecast_formation"](day, by_lead, by_source, cash, {}, config)
        price_by_class = {r["securityId"]: r for r in growth["rows"]}
        for original in roster:
            active = price_by_class.get(original["securityId"])
            if active is None:
                continue
            prices = {}
            for h, estimates in active["forecasts"].items():
                garp, lead = estimates[GARP], estimates[LEAD]
                prices[h] = {m: estimates[m] for m in ("fixed8", "fixed10", LEAD, GARP)} | {
                    BLEND: statistics.fmean([lead, garp]) if garp is not None else None}
            original["forecasts"] = prices
            if original["eligibleBeforeHealthScreen"] and prices["5"][GARP] is None:
                original["eligibleBeforeHealthScreen"] = False
                original["eligible"], original["withheld"] = False, "no-comparable-diluted-earnings-or-peer-basis"
        cohorts[day] = roster
    return cohorts


def matched_metrics(eligible, actual, h, market, *, methods=CORE, annual_price_hurdle=None):
    k = str(h)
    priced, missing = [], []
    for row in eligible:
        value = actual[row["securityId"]]
        assert value["formationClose"] == row["price"] and value["marketCap"] == row["weight"]
        parent = row["forecasts"][k] | {"incumbentDcf": value.get("incumbent", {}).get(k),
                                        "anchoredDcf": value.get("candidate", {}).get(k)}
        if not all(parent[m] is not None for m in methods):
            continue
        terminal = value["observed"][k]
        normalized = {"price": row["price"], "weight": row["weight"], "ticker": row["ticker"],
                      "forecasts": parent, "actual": terminal}
        if terminal is None:
            missing.append(normalized)
        else:
            errors = {m: 100 * (parent[m] - terminal) / row["price"] for m in methods}
            priced.append(normalized | {"errors": errors})
    forecastable = priced + missing
    total = sum(row["weight"] for row in forecastable)
    if not priced:
        return {"eligible": len(eligible), "forecastable": len(forecastable), "matched": 0, "metrics": {}}
    largest = max(priced, key=lambda row: row["weight"])
    metrics = OPERATING["PRIOR"]["statistics_for"]
    control = READ(V["CALLS"]["REGISTRATION"])
    discount = 1 - control["minimumDiscount"]
    reference = control["benchmarkRates"][0] if annual_price_hurdle is None else annual_price_hurdle
    hurdle = (1 + reference) ** h / discount
    winners = {row["ticker"] for row in priced if row["actual"] > row["price"] * market / discount}
    pairs = [(winner, other) for winner in priced if winner["ticker"] in winners
             for other in priced if other["ticker"] not in winners]
    calls, bounds, ordering = {}, {}, {}
    for m in methods:
        resolved = [r for r in priced if r["forecasts"][m] >= hurdle * r["price"]]
        unresolved = [r for r in missing if r["forecasts"][m] >= hurdle * r["price"]]
        estimate = sum(r["weight"] * (abs(r["errors"][m]) - abs(r["errors"]["fixed10"])) for r in priced)
        width = sum(100 * r["weight"] * abs(r["forecasts"][m] - r["forecasts"]["fixed10"]) / r["price"] for r in missing)
        bounds[m] = [(estimate - width) / total, (estimate + width) / total]
        calls[m] = {"resolved": len(resolved), "unresolved": len(unresolved), "hits": sum(r["ticker"] in winners for r in resolved)}
        scores = {r["ticker"]: r["forecasts"][m] / r["price"] for r in priced}
        correct = sum(0.5 if math.isclose(scores[a["ticker"]], scores[b["ticker"]], rel_tol=1e-12)
                      else float(scores[a["ticker"]] > scores[b["ticker"]]) for a, b in pairs)
        ordering[m] = correct / len(pairs) if pairs else None
    return {"eligible": len(eligible), "forecastable": len(forecastable), "matched": len(priced),
            "matchedEligibleWeightShare": sum(r["weight"] for r in priced) / sum(r["weight"] for r in eligible),
            "largestMatched": largest["ticker"], "metrics": metrics(priced, methods),
            "withoutLargest": metrics([r for r in priced if r is not largest], methods) if len(priced) > 1 else {},
            "maeDifferenceVsFixed10BoundsPp": bounds, "majorIndexWinners": len(winners), "calls": calls,
            "winnerOtherPairs": len(pairs), "winnerRankedAboveOther": ordering}


def score(forecast_file, forecast_sha, price_file, price_sha, index_file):
    assert HASH(forecast_file.read_bytes()) == forecast_sha and HASH(price_file.read_bytes()) == price_sha
    forecasts = READ(forecast_file)
    assert forecasts["registrationSha256"] == HASH(REGISTER.read_bytes())
    index = V["market_path"](index_file)
    windows = []
    for window in READ(price_file)["windows"]:
        day, h, terminal = (window[k] for k in ("formation", "horizon", "through"))
        index_day, ratio = index[day, h]
        assert index_day == terminal
        rows = forecasts["cohorts"][day]
        actual = {r["securityId"]: r for r in window["observations"]}
        assert len(rows) == len(actual)
        comparisons = {}
        for cap in CAPS:
            active = [r for r in rows if r["weight"] >= cap]
            comparisons[str(cap)] = {"frozenRoster": len(active),
                                     "ineligible": Counter(r["withheld"] for r in active if not r["eligible"]),
                                     "healthy": matched_metrics([r for r in active if r["eligible"]], actual, h, ratio),
                                     "beforeHealthScreen": matched_metrics([r for r in active if r["eligibleBeforeHealthScreen"]],
                                                                           actual, h, ratio)}
        windows.append({"formation": day, "horizon": h, "terminal": terminal, "priceEvidence": window["priceEvidence"],
                        "comparisons": comparisons})
    return {"registrationSha256": forecasts["registrationSha256"], "forecastSha256": forecast_sha,
            "priceSha256": price_sha, "windows": windows}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="mode", required=True)
    for mode, params in (("extract", ("inputs", "packet", "financials")), ("freeze", ("extract_file",)),
                         ("score", ("forecast_file", "price_file", "index"))):
        command = sub.add_parser(mode)
        for key in params:
            command.add_argument(key, type=Path)
        if mode == "freeze":
            command.add_argument("extract_sha")
        if mode == "score":
            command.add_argument("forecast_sha")
            command.add_argument("price_sha")
    a = cli.parse_args()
    config = registration()
    if a.mode == "extract":
        data = extract(input_rows(a.inputs, a.packet, config), a.financials, config)
    elif a.mode == "freeze":
        data = forecast(a.extract_file, a.extract_sha)
    else:
        data = score(a.forecast_file, a.forecast_sha, a.price_file, a.price_sha, a.index)
    print(json.dumps(data, indent=2))
