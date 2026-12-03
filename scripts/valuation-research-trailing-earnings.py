"""Compare unchanged growth-price rules on quarterly versus trailing-year inputs."""

import argparse
from copy import deepcopy
from datetime import date, datetime, timedelta
import gzip
import json
from pathlib import Path
import runpy
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTER = RESEARCH / "fair-value-trailing-earnings-registration.json"
RECEIPT = RESEARCH / "fair-value-trailing-earnings-receipt.json"
V = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-validation.py")))
E = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-endpoint.py")))
READ, HASH, PRIMARY = V["READ"], V["HASH"], V["PRIMARY"]
ECONOMICS = V["ECONOMICS"]
ORIGINAL = "publishedGrowth"
QUARTER = "matchedPeerQuarter"
TRAILING = "matchedPeerTrailing"
FALLBACK = "trailingWithFallback"
CONTROL = ("fixed8", "fixed10", "upsideProtected")
REVENUES = ECONOMICS["FLOW"]["sales"]
OPERATING = "OperatingIncomeLoss"
LIVE_NAME = "fair-value-current-stock-screen-2026-11-30-scorecard.json"
TRAINING_RECEIPT = "fair-value-shortlist-underwriting-validation-receipt.json"


def span_days(start, end):
    return (date.fromisoformat(end) - date.fromisoformat(start)).days + 1


def near_year(new, old):
    return 345 <= span_days(old, new) - 1 <= 385


def before(day):
    return (date.fromisoformat(day) - timedelta(days=1)).isoformat()


def by_span(records):
    index = {}
    for row in records:
        key = (row["start"], row["end"])
        index.setdefault(key, set()).add(row["val"])
    return {key: next(iter(values)) for key, values in index.items() if len(values) == 1}


def first_accession(rows, period_end, eligible, before_filing):
    candidates = {(row["filed"], row["accn"]) for row in rows
                  if row["end"] == period_end and row["filed"] < before_filing and eligible(row)}
    if not candidates:
        return None
    day = min(report[0] for report in candidates)
    exact = [acc for filed, acc in candidates if filed == day]
    return (day, exact[0]) if len(exact) == 1 else None


def comparable_annual_pair(facts, latest, formation, revision_limit):
    if not latest or not formation or not latest.get("current") or not latest.get("prior"):
        return None, "missing-original-period-or-filing"
    now, old = (latest[k] for k in ("current", "prior"))
    if min(now["days"], old["days"]) >= 330:
        return {"facts": latest, "evidence": {"method": "reported-annual", "filing": formation}}, None

    published = formation["filed"]
    cutoff = formation["accession"]
    all_metrics = {}
    for tag in (OPERATING, *REVENUES):
        all_metrics[tag] = [row for row in facts.get(tag, {}).get("units", {}).get("USD", [])
                            if row["form"] in ("10-K", "10-Q") and row.get("start")
                            and (row["filed"] < published or (row["filed"] == published and row["accn"] == cutoff))]
    ebit = all_metrics[OPERATING]
    recent = [row for row in ebit if row["form"] == "10-Q" and row["accn"] == cutoff]
    latest_spans = by_span(recent)
    counts = [key for key in latest_spans if key[1] == now["end"] and 70 <= span_days(*key) <= 310]
    if not counts:
        return None, "missing-current-ytd-operating-income"
    up = min(counts)
    prior_ytd = [p for p in latest_spans if p[1] == old["end"] and near_year(up[0], p[0])
                 and abs(span_days(*up) - span_days(*p)) <= 14]
    if len(prior_ytd) != 1:
        return None, "missing-comparable-prior-ytd-operating-income"
    down, = prior_ytd
    previous = first_accession(ebit, down[1], lambda r: r["form"] == "10-Q" and r["start"] == down[0], published)
    if not previous:
        return None, "missing-original-prior-quarter"
    previous_day, previous_acc = previous
    old_spans = by_span(r for r in ebit if r["accn"] == previous_acc and r["filed"] == previous_day)
    earlier_ytd = [p for p in old_spans if near_year(down[0], p[0]) and near_year(down[1], p[1])
                   and abs(span_days(*down) - span_days(*p)) <= 14]
    if len(earlier_ytd) != 1 or down not in old_spans:
        return None, "missing-original-comparable-ytd"
    prior_prior, = earlier_ytd
    fiscal, old_fiscal = (down[0], before(up[0])), (prior_prior[0], before(down[0]))
    if not all(345 <= span_days(*span) <= 385 for span in (fiscal, old_fiscal)):
        return None, "fiscal-period-join-unavailable"
    annual = first_accession(ebit, fiscal[1], lambda r: r["form"] == "10-K" and r["start"] == fiscal[0], published)
    if not annual:
        return None, "missing-original-annual-filing"
    annual_day, annual_acc = annual
    def components(tag):
        data = all_metrics[tag]
        interim = by_span(r for r in data if r["accn"] == cutoff)
        past = by_span(r for r in data if r["accn"] == previous_acc and r["filed"] == previous_day)
        full = by_span(r for r in data if r["accn"] == annual_acc and r["filed"] == annual_day)
        if not ({up, down} <= interim.keys() and {down, prior_prior} <= past.keys() and {fiscal, old_fiscal} <= full.keys()):
            return None
        if abs(interim[down] - past[down]) > max(1, abs(past[down]) * revision_limit):
            return None
        return ([full[fiscal], interim[up], interim[down]], [full[old_fiscal], past[down], past[prior_prior]])

    sales = next(((tag, value) for tag in REVENUES if (value := components(tag)) is not None), None)
    op = components(OPERATING)
    if sales is None or op is None:
        return None, "incomplete-or-revised-statement-components"
    revenue_tag, amounts = sales
    result = {}
    for i, (name, ttm_end, subtraction) in enumerate((("current", up[1], down), ("prior", down[1], prior_prior))):
        # The retained parts of the annual report begin immediately after
        # its subtracted prior YTD reaches the comparison quarter-end.
        days = span_days(subtraction[1], ttm_end) - 1
        operating = op[i][0] + op[i][1] - op[i][2]
        revenue = amounts[i][0] + amounts[i][1] - amounts[i][2]
        if not 345 <= days <= 385 or min(operating, revenue) <= 0:
            return None, "nonpositive-or-incompatible-trailing-operating-results"
        result[name] = {"start": (date.fromisoformat(subtraction[1]) + timedelta(days=1)).isoformat(),
                        "end": ttm_end, "days": days, "operatingIncome": operating, "revenue": revenue}
    return {"facts": {"revenueTag": revenue_tag, **result},
            "evidence": {"method": "original-ytd-bridge", "currentAccession": cutoff, "priorAccession": previous_acc,
                         "annualAccession": annual_acc, "annualFiled": annual_day, "priorFiled": previous_day,
                         "revenuePieces": amounts, "operatingIncomePieces": op,
                         "componentSpans": {"fiscal": fiscal, "previousFiscal": old_fiscal, "currentYtd": up,
                                            "previousYtd": down, "earlierYtd": prior_prior}}}, None


def using_same_peers(day, rows, source, rules):
    settings = READ(ECONOMICS["REGISTER"])
    available = {}
    revised = {}
    reasons = {}
    for r in rows:
        cik = r["issuerId"]
        old, fact_tree = source[cik]
        if not r.get("shareEvidence") or r["forecasts"]["5"][PRIMARY] is None:
            reasons[cik] = "unavailable-original-operating-share-forecast"
            continue
        trailing, reason = comparable_annual_pair(fact_tree, old.get("facts"), old.get("filing"), rules["maximumComparableRelativeRevision"])
        if reason:
            reasons[cik] = reason
        else:
            available[cik] = trailing
            revised[cik] = {**old, "facts": trailing["facts"]}
    eligible = [r for r in rows if r["issuerId"] in available]
    cash = {r["issuerId"]: {str(h): {"normalizedOwnerCash": None} for h in settings["horizons"]} for r in eligible}
    baseline = {r["issuerId"]: source[r["issuerId"]][0] for r in eligible}
    q, t = (ECONOMICS["forecast_formation"](day, deepcopy(eligible), reports, cash, {}, settings)
            for reports in (baseline, revised))
    replacements = {}
    for recent, trailing in zip(q["rows"], t["rows"], strict=True):
        assert recent["issuerId"] == trailing["issuerId"]
        replacements[recent["issuerId"]] = {h: (estimate[PRIMARY], trailing["forecasts"][h][PRIMARY])
                                            for h, estimate in recent["forecasts"].items()}
    outcomes = []
    for row in rows:
        cik = row["issuerId"]
        forecasts = {}
        for h, values in row["forecasts"].items():
            published = values[PRIMARY]
            same_quarter, trailing = replacements.get(cik, {}).get(h, (None, None))
            forecasts[h] = {**{m: values[m] for m in CONTROL}, ORIGINAL: published,
                             QUARTER: same_quarter, TRAILING: trailing,
                             FALLBACK: trailing if trailing is not None else published}
        outcomes.append({**{k: row[k] for k in ("ticker", "issuerId", "price", "weight", "securityId")},
                         "forecasts": forecasts, "accounting": available.get(cik), "unavailable": reasons.get(cik)})
    return {"recentMultiple": q["medianMultiple"], "trailingMultiple": t["medianMultiple"], "rows": outcomes}


def historical(directory, cash_file, facts, shortlist):
    receipt = READ(RESEARCH / TRAINING_RECEIPT)
    assert HASH(shortlist.read_bytes()) == receipt["forecastSha256"]
    rules = READ(REGISTER)
    prior = READ(shortlist)["cohorts"]
    cohorts = {}
    for day, book, sources, raw in V["prepare_formations"](directory, cash_file, facts, READ(V["REGISTRATION"])):
        result = using_same_peers(day, book["rows"], {cik: (r, raw[cik]) for cik, r in sources.items()}, rules)
        for row, earlier in zip(result["rows"], prior[day], strict=True):
            assert all(row[key] == earlier[key] for key in ("ticker", "price", "issuerId", "securityId", "weight"))
            assert row["forecasts"]["5"][ORIGINAL] == earlier["forecasts"]["5"][PRIMARY]
            row["qualifiedHealthyGrowth"] = earlier["eligible"]
        cohorts[day] = result
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": cohorts,
            "priorForecastSha256": receipt["forecastSha256"]}


def current(screen_file, facts_root):
    checked = READ(RESEARCH / LIVE_NAME)
    assert HASH(screen_file.read_bytes()) == checked["archivedObjects"]["final-screen.json"]
    evidence = READ(screen_file)
    rows = evidence["book"]["rows"]
    inputs = {}
    for r in rows:
        cik = r["issuerId"]
        name = "facts/" + cik + ".json.gz"
        raw = gzip.decompress((facts_root / name).read_bytes())
        assert HASH(raw) == evidence["sources"][name]
        inputs[cik] = (r, json.loads(raw)["facts"]["us-gaap"])
    result = using_same_peers(evidence["formation"], rows, inputs, READ(REGISTER))
    for output, row in zip(result["rows"], rows, strict=True):
        output["qualifiedHealthyGrowth"] = row["screenHealth"]["pass"] and row["signals"]["revenueGrowth"] > 0
    return {"role": READ(REGISTER)["role"], "registrationSha256": HASH(REGISTER.read_bytes()), "formation": evidence["formation"],
            "sourceScreenSha256": checked["archivedObjects"]["final-screen.json"], **result}


def measure(rows, h, methods, ratio):
    estimates = [{**r, "estimates": r["forecasts"][h]} for r in rows if all(r["forecasts"][h][m] is not None for m in methods)]
    priced = [{**r, "errors": {name: 100 * (r["estimates"][name] - r["actual"]) / r["price"] for name in methods}}
              for r in estimates if r["actual"] is not None]
    rules = READ(V["CALLS"]["REGISTRATION"])
    margin = 1 - rules["minimumDiscount"]
    primary = (1 + rules["benchmarkRates"][0]) ** int(h) / margin
    counts = {}
    for outcome, multiple in (("fixedHurdle", primary), ("beatIndex", ratio), ("beatIndexBy25Pct", ratio / margin)):
        if outcome == "fixedHurdle":
            winners = {r["ticker"] for r in priced if r["actual"] >= r["price"] * multiple}
        else:
            winners = {r["ticker"] for r in priced if r["actual"] > r["price"] * multiple}
        counts[outcome] = {}
        for m in methods:
            flagged = [r for r in estimates if r["estimates"][m] >= r["price"] * primary]
            resolved = [r for r in flagged if r["actual"] is not None]
            hits = [r["ticker"] for r in resolved if r["ticker"] in winners]
            counts[outcome][m] = {"eligible": len(estimates), "matched": len(priced), "winners": len(winners),
                                  "calls": len(flagged), "resolvedCalls": len(resolved), "hits": len(hits),
                                  "falsePositives": len(resolved) - len(hits), "missedWinners": len(winners) - len(hits)}
    return {"eligible": len(estimates), "matched": len(priced), "price": E["summarize"](priced, "errors"), "counts": counts}


def evaluate(forecast_file, sha, directory, index_file):
    assert HASH(forecast_file.read_bytes()) == sha
    book = READ(forecast_file)
    assert book["registrationSha256"] == HASH(REGISTER.read_bytes())
    market = V["market_path"](index_file)
    underlying = V["EXPECTED"]["validation_inputs"](directory)[1]
    windows = []
    for (day, h), (terminal, index_ratio) in market.items():
        samples = underlying[(day, h)]
        roster = book["cohorts"][day]["rows"]
        V["NORMAL"]["verify_roster"](roster, samples["rows"], h)
        closes = {r["ticker"]: p for r, p in samples["matched"]}
        rows = [{**r, "actual": closes.get(r["ticker"])} for r in roster if r["qualifiedHealthyGrowth"]]
        common = (*CONTROL, ORIGINAL, QUARTER, TRAILING)
        interim = [row for row in rows if row["accounting"] and row["accounting"]["evidence"]["method"] == "original-ytd-bridge"]
        windows.append({"formation": day, "horizon": h, "terminal": terminal,
                        "sharedPeers": measure(rows, str(h), common, index_ratio),
                        "interimOnly": measure(interim, str(h), common, index_ratio),
                        "allHealthy": measure(rows, str(h), (*CONTROL, ORIGINAL, FALLBACK), index_ratio)})
    totals = {}
    for h in sorted({r["horizon"] for r in windows}):
        stats = {}
        for group in ("sharedPeers", "interimOnly", "allHealthy"):
            cells = [r[group] for r in windows if r["horizon"] == h]
            totals_by_method = {}
            for outcome in cells[0]["counts"]:
                totals_by_method[outcome] = {
                    name: {key: sum(w["counts"][outcome][name][key] for w in cells) for key in entries}
                    for name, entries in cells[0]["counts"][outcome].items()
                }
            metrics = [cell["price"] for cell in cells if cell["matched"]]
            stats[group] = {"weightedMaePp": {name: statistics.fmean(w[name]["weightedMaePp"] for w in metrics)
                                              for name in metrics[0]} if metrics else {},
                            "counts": totals_by_method, "includedWindows": len(metrics)}
        totals[str(h)] = stats
    return {"role": book["role"], "registrationSha256": book["registrationSha256"], "forecastSha256": sha,
            "totals": totals, "windows": windows}


def upcoming(book):
    copy = READ(RESEARCH / "fair-value-december-2021-forward-review-freeze.json")
    day, h = copy["formation"], copy["upcomingValidation"]["horizon"]
    rows = [r for r in book["cohorts"][day]["rows"] if r["qualifiedHealthyGrowth"]]
    flags = {}
    rules = READ(V["CALLS"]["REGISTRATION"])
    for method in (ORIGINAL, QUARTER, TRAILING, FALLBACK):
        flags[method] = [r["ticker"] for r in rows if (value := r["forecasts"][str(h)][method]) is not None
                         and value >= r["price"] * (1 + rules["benchmarkRates"][0]) ** h / (1 - rules["minimumDiscount"])]
    return {"formation": day, "horizon": h, "scheduledCloseUtc": copy["upcomingValidation"]["scheduledCloseUtc"],
            "originalForecastSha256": copy["objects"]["forecast.json"], "eligible": len(rows), "flags": flags}


def forward(path, day, horizon, terminal, original_sha, baseline, marks, market_file, market_source):
    receipt = READ(RECEIPT)
    key = receipt["forward"]
    close = datetime.fromisoformat(key["scheduledCloseUtc"])
    assert (day, horizon, terminal, original_sha) == (key["formation"], key["horizon"], close.date().isoformat(), key["originalForecastSha256"])
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) < close < datetime.now(close.tzinfo)
    original = receipt["objects"]["forecast.json"]
    assert HASH(path.read_bytes()) == original
    book = READ(path)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    assert upcoming(book) == key
    roster = book["cohorts"][day]["rows"]
    V["NORMAL"]["verify_roster"](roster, baseline, horizon)
    rows = [{**r, "actual": marks[r["ticker"]]} for r in roster if r["qualifiedHealthyGrowth"]]
    index_ratio = V["forward_market_factor"](market_file, market_source, day, terminal)
    return {"forecastSha256": original, "horizon": horizon, "terminal": terminal, "eligible": len(rows),
            "sharedPeers": measure(rows, str(horizon), (*CONTROL, ORIGINAL, QUARTER, TRAILING), index_ratio),
            "allHealthy": measure(rows, str(horizon), (*CONTROL, ORIGINAL, FALLBACK), index_ratio), "flags": key["flags"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    archive = commands.add_parser("historical")
    for name in ("directory", "cash", "facts", "previous"):
        archive.add_argument(name, type=Path)
    live = commands.add_parser("current")
    live.add_argument("screen", type=Path)
    live.add_argument("facts_root", type=Path)
    evaluate_parser = commands.add_parser("score")
    evaluate_parser.add_argument("forecast", type=Path)
    evaluate_parser.add_argument("sha")
    for name in ("directory", "index"):
        evaluate_parser.add_argument(name, type=Path)
    a = parser.parse_args()
    if a.command == "historical":
        result = historical(a.directory, a.cash, a.facts, a.previous)
    elif a.command == "current":
        result = current(a.screen, a.facts_root)
    else:
        result = evaluate(a.forecast, a.sha, a.directory, a.index)
    print(json.dumps(result, indent=2))
