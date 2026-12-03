"""Compare a company's own historical valuation multiple with the peer anchor."""

import argparse
from bisect import bisect_right
from datetime import date, datetime, timedelta, timezone
import json
import math
from pathlib import Path
import re
import runpy
from statistics import median
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
ENTERPRISE = runpy.run_path(str(HERE / "valuation-research-enterprise-multiple.py"))
FIVE = runpy.run_path(str(HERE / "valuation-research-broad-five-year.py"))
STYLE, DURABLE, ECON, RANKING = (ENTERPRISE[key] for key in ("STYLE", "DURABLE", "ECON", "RANKING"))
READ, HASH, RESEARCH, pinned = (ENTERPRISE[key] for key in ("READ", "HASH", "RESEARCH", "pinned"))
REGISTER = RESEARCH / "fair-value-own-multiple-registration.json"
RECEIPT = RESEARCH / "fair-value-own-multiple-receipt.json"
GARP, CAPPED, OWN, OWN_CAPPED = "growthAtReasonablePrice", "equalBlendCappedAt40Pct", "ownMultiple", "ownMultipleCapped"
METHODS = (CAPPED, OWN_CAPPED, GARP, OWN, "upsideProtected", "fixed10")
SHARES = "WeightedAverageNumberOfDilutedSharesOutstanding"
SPLIT = "StockholdersEquityNoteStockSplitConversionRatio1"


def plan():
    rules = READ(REGISTER)
    inputs = {name: json.loads(pinned(RESEARCH / name, digest)) for name, digest in rules["inputs"].items()}
    return rules, inputs


def price_inputs(root, rules, inputs):
    limits = rules["sourceManifests"]
    charts = json.loads(pinned(root / "registry" / "charts.json", limits["charts.json"]))
    identity = json.loads(pinned(root / "registry" / "identity.json", limits["identity.json"]))
    assert charts["identitySha256"] == limits["identity.json"]
    assert identity["snapshotSha256"] == rules["inputs"]["company-decisions-2026-12-01.json"]
    known = inputs["company-decisions-2026-12-01.json"]
    by_class = {row["securityId"]: row["ticker"] for row in known["companies"] + known["withheld"]
                if row.get("securityId") and row.get("ticker")}
    assert all(by_class.get(sid, ticker) == ticker for book in identity["symbols"].values() for sid, ticker in book.items())
    through = date.fromisoformat(rules["latestSession"]) + timedelta(days=1)
    start = int(datetime.fromisoformat(rules["earliestQuoteDay"]).replace(tzinfo=timezone.utc).timestamp())
    stop = int(datetime.fromisoformat(through.isoformat()).replace(tzinfo=timezone.utc).timestamp())
    results = {}
    for ticker, source in charts["sources"].items():
        if source.get("status") == "unavailable":
            continue
        assert re.fullmatch(r"[A-Z0-9-]+", ticker)
        addr = urlsplit(source["url"])
        assert addr.scheme == "https" and addr.netloc in {"query1.finance.yahoo.com", "query2.finance.yahoo.com"}
        assert addr.path == f"/v8/finance/chart/{ticker}" and parse_qs(addr.query) == {
            "period1": [str(start)], "period2": [str(stop)], "interval": ["1d"], "events": ["div,splits"]}
        path = root / "charts" / f"{ticker}.json"
        pinned(path, source["sha256"])
        closes, changes, splits = FIVE["chart_splits"](path)
        assert rules["earliestQuoteDay"] <= min(closes) <= max(closes) <= rules["latestSession"]
        assert len(closes) == source["sessions"]
        results[ticker] = (closes, sorted(day for day, price in closes.items() if price and price > 0), set(changes), splits)
    return identity["symbols"], results


def own_history(facts, chart, day, quote, rules):
    if not chart or not chart[0].get(day):
        return []
    closes, sessions, changes, splits = chart
    start_age, end_age = rules["minimumYearsBeforeFormation"], rules["maximumYearsBeforeFormation"]
    birth = date.fromisoformat(day)
    share_facts = facts.get(SHARES, {}).get("units", {}).get("shares", [])
    split_facts = [fact for fact in facts.get(SPLIT, {}).get("units", {}).get("pure", [])
                   if not fact.get("start") and fact["filed"] < day]
    history = []
    for annual in ECON["annual_history"](facts, day, end_age + 2, verified_debt=True):
        filing = annual["filed"]
        age = (birth - date.fromisoformat(filing)).days / 365.2425
        if not start_age <= age <= end_age or annual.get("op", 0) <= 0 or "start" not in annual:
            continue
        values = {item["val"] for item in share_facts if item.get("start") == annual["start"] and item["end"] == annual["end"]
                  and item["accn"] == annual["accession"] and item["filed"] == filing and item["val"] > 0}
        next_session = bisect_right(sessions, filing)
        if len(values) != 1 or next_session == len(sessions):
            continue
        session = sessions[next_session]
        price_day = date.fromisoformat(session)
        if session >= day or price_day - date.fromisoformat(filing) > timedelta(days=rules["maximumDaysAfterFiling"]):
            continue
        if any(filing <= observed <= session for observed in changes):
            continue
        between = {observed for observed in changes if session < observed <= day}
        if any(observed not in splits or not float(splits[observed]).is_integer() or splits[observed] < 2 or
               not any(math.isclose(fact["val"], splits[observed], rel_tol=1e-9)
                       and abs((date.fromisoformat(fact["end"]) - date.fromisoformat(observed)).days) <= rules["splitCorroborationDays"]
                       for fact in split_facts) for observed in between):
            continue
        factor = math.prod(splits[observed] for observed in sorted(between))
        annual_days = (date.fromisoformat(annual["end"]) - date.fromisoformat(annual["start"])).days + 1
        historical_eps = annual["op"] * 365.2425 / annual_days / next(iter(values)) / factor
        historical_quote = quote * closes[session] / closes[day]
        history.append({"accession": annual["accession"], "filed": filing, "session": session, "splitFactor": factor,
                        "operatingEps": historical_eps, "formationBasisQuote": historical_quote,
                        "multiple": historical_quote / historical_eps})
    return history


def freeze(formation_root, facts_root, charts_root):
    rules, inputs = plan()
    economics = inputs["fair-value-business-economics-registration.json"]
    cap_rule = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    facts = ENTERPRISE["source_facts"](facts_root, inputs["fair-value-enterprise-multiple-registration.json"])
    symbols, charts = price_inputs(charts_root, rules, inputs)
    convergence = economics["medianMultipleLogWeight"]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        day, pin = spec["formation"], spec["files"]["forecast.json"]
        book = json.loads(pinned(formation_root / name / "forecast.json", pin))
        assert book["formation"] == day
        bases = {row["securityId"]: basis for row in book["rows"] if row.get("forecasts")
                 and (basis := DURABLE["operating_basis"](row)) is not None}
        peer = median(base["multiple"] for base in bases.values())
        facts_for_date = facts.get(name, facts["base"])
        rows = {}
        for row in book["rows"]:
            if not row["eligible"]:
                continue
            sid, cik, price = row["securityId"], row["issuerId"], row["price"]
            ticker = symbols[name].get(sid)
            history = own_history(facts_for_date.get(cik, {}), charts.get(ticker), day, price, rules)
            own = median(anchor["multiple"] for anchor in history) if len(history) >= rules["minimumAnnualObservations"] else None
            # The existing and candidate models use the same starting multiple and earnings forecast.
            adjustment = (own / peer) ** convergence if own is not None else 1.0
            forecasts = {}
            for horizon, point in row["forecasts"].items():
                revised = point[GARP] * adjustment
                baseline = ENTERPRISE["capped"](row, point, point[GARP], cap_rule)
                assert math.isclose(baseline, point.get(CAPPED, baseline), rel_tol=1e-12)
                forecasts[horizon] = {GARP: point[GARP], CAPPED: baseline, OWN: revised,
                                      OWN_CAPPED: ENTERPRISE["capped"](row, point, revised, cap_rule),
                                      "upsideProtected": point["upsideProtected"], "fixed10": point["fixed10"]}
            rows[sid] = {key: row[key] for key in ("issuerId", "price", "weight")} | {
                "ticker": ticker, "history": history, "ownMedianMultiple": own, "forecasts": forecasts}
        cohorts[name] = {"formation": day, "terminal": book["terminal"], "sourceForecastSha256": pin,
                         "peerMedianMultiple": peer, "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": cohorts}


def evaluate(forecast, development):
    rules, inputs = plan()
    receipt = READ(RECEIPT)
    raw = pinned(forecast, receipt["objects"]["forecasts.json"])
    book = json.loads(raw)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    decision = inputs["fair-value-undervaluation-registration.json"]
    rate, discount = decision["benchmarkRates"][0], decision["minimumDiscount"]
    ranking = inputs["fair-value-shortlist-ranking-registration.json"]
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    cap = sample["minimumCapitalization"]
    forecasts, coverage = {}, {}
    for name, spec in sample["cohorts"].items():
        if "development" not in spec:
            continue
        pin = spec["development"]
        outcome = json.loads(pinned(development / name / "outcome.json", pin["files"]["outcome.json"]))
        index = development / name / "sp500.csv"
        pinned(index, pin["files"]["sp500.csv"])
        levels = STYLE["RANGES"]["BROAD"]["V"]["market_closes"](index)
        day, terminal, horizon = outcome["formation"], outcome["terminal"], outcome["horizon"]
        source = book["cohorts"][name]
        assert (day, horizon) == (source["formation"], pin["horizon"])
        assert (outcome.get("forecastSha256") or outcome["originalForecastSha256"]) == source["sourceForecastSha256"]
        cases = {row["securityId"]: row for row in outcome["cases"] if row["healthy"]}
        assert cases.keys() == source["rows"].keys()
        rows = [row | {"forecasts": row["forecasts"][str(horizon)], "observed": cases[sid]["observedPrice"],
                       "name": cases[sid]["ticker"] or sid, "indexRatio": levels[terminal] / levels[day]}
                for sid, row in source["rows"].items() if row["weight"] >= cap]
        qualified = [row for row in rows if row["ownMedianMultiple"] is not None]
        coverage[day] = {"eligible": len(rows), "withOwnHistory": len(qualified),
                         "withOwnHistoryCapitalShare": sum(row["weight"] for row in qualified) / sum(row["weight"] for row in rows)}
        forecasts.setdefault(horizon, {})[day] = rows
    results = {h: {"priceAndCalls": STYLE["report_methods"](rows, METHODS, rate, discount, h),
                   "sameSize": RANKING["compare"](rows, METHODS, h, rate, discount, ranking)} for h, rows in forecasts.items()}
    five = results[5]
    errors = five["priceAndCalls"]["error"]
    counts = five["sameSize"]["methods"]
    advance = all(errors[OWN_CAPPED][key] < errors[CAPPED][key] for key in ("maePp", "rmsePp")) and (
        counts[OWN_CAPPED]["hits"] >= counts[CAPPED]["hits"])
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "forecastSha256": HASH(raw), "coverage": coverage,
            "development": results, "advanceCandidate": advance}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    prep = modes.add_parser("freeze")
    for argument in ("formations", "facts", "charts"):
        prep.add_argument(argument, type=Path)
    score = modes.add_parser("score")
    score.add_argument("forecasts", type=Path)
    score.add_argument("development", type=Path)
    args = parser.parse_args()
    result = freeze(args.formations, args.facts, args.charts) if args.mode == "freeze" else evaluate(args.forecasts, args.development)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
