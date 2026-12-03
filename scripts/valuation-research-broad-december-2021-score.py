"""Verify terminal prices and score the frozen large operating-company forecasts."""

import argparse
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
import gzip
import json
import math
from pathlib import Path
import re
import runpy
import subprocess
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree

SCRIPTS = Path(__file__).resolve().parent
FIVE = runpy.run_path(str(SCRIPTS / "valuation-research-broad-five-year.py"))
BROAD, READ, HASH, CHECKED = (FIVE[k] for k in ("BROAD", "READ", "HASH", "checked"))
RESEARCH = FIVE["RESEARCH"]
REGISTRATION = RESEARCH / "fair-value-broad-december-2021-registration.json"
FREEZE = RESEARCH / "fair-value-broad-december-2021-freeze.json"
PRICE_RULES = RESEARCH / "fair-value-broad-five-year-registration.json"
EARLIER = RESEARCH / "fair-value-december-2021-forward-review-registration.json"
ANCHOR_REPORT = RESEARCH / "fair-value-december-2021-forward-review-three-year-score.json"
ANCHOR_SHA256 = "23e0e7a918c9b5397e0e065db937d2c3b72136a5e03a922989c554eedea9d03d"
COMBINATION_FREEZE = RESEARCH / "fair-value-combination-receipt.json"
CAPPED_FREEZE = RESEARCH / "fair-value-capped-transfer-receipt.json"
FRED_URL = "https://fred.stlouisfed.org/graph/fredgraph.csv?id=SP500"
NASDAQ, SEC, INTERIM = (FIVE[k] for k in ("NASDAQ", "SEC", "INTERIM"))


def check_custody(ledger, formation, terminal):
    if ledger is None:
        raise ValueError("Supply the authoritative ledger for the five-year outcome comparison.")
    guard = """
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [script, history, ledger, from, through] = process.argv.splice(1);
const authoritative = process.env.AMBER_RESEARCH_AUTHORITATIVE_STORE;
assert.ok(authoritative, "Configure the authoritative research store.");
assert.equal(realpathSync(ledger), realpathSync(resolve(authoritative, "ledger.json")));
const { custody } = await import(pathToFileURL(script).href);
const read = (path) => JSON.parse(readFileSync(path));
assert.deepEqual(custody(read(history), read(ledger), { from, through }), []);
"""
    subprocess.run(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", guard,
                    str(SCRIPTS / "valuation-research-seven-year-readiness.ts"), str(RESEARCH / "history.json"),
                    str(ledger), formation, terminal], check=True)


def eligible_rows(book, rules):
    return [r for r in book["rows"] if r["eligibleBeforeHealthScreen"] and r["weight"] >= rules["minimumMarketCap"]]


def price_sources(market, manifests, endpoint, expected_funds):
    reports = []
    for name, spec in expected_funds.items():
        source = manifests[name]
        url = urlsplit(source["url"])
        assert url.scheme == "https" and url.netloc == "www.sec.gov"
        assert url.path.startswith(f"/Archives/edgar/data/{int(spec['cik'])}/") and url.path.endswith("/primary_doc.xml")
        if "url" in spec:
            assert source["url"] == spec["url"]
        raw = CHECKED(market / name, source["sha256"])
        if "series" in spec:
            assert ElementTree.fromstring(raw).findtext(".//{*}seriesId") == spec["series"]
        reports.append(INTERIM["FUND_MARKS"](market / name, endpoint, spec["cik"]))
    assert len(reports) == 2
    return reports


def attach_fund_sources(market, sources, formation, registration_hash, spec):
    receipt = market / "fund-sources.json"
    if not receipt.is_file():
        return sources, None
    raw = receipt.read_bytes()
    captured = json.loads(raw)
    assert (captured["formation"], captured["formationRegistrationSha256"], captured["terminal"], captured["reportDate"]) == (
        formation, registration_hash, spec["close"], spec["reportDate"])
    checked = dict(sources)
    for name in [*spec["funds"], "sp500.csv"]:
        source = captured["sources"].get(name)
        if source is None:
            raise ValueError(f"The terminal fund capture is waiting for {name}.")
        assert name not in checked or checked[name] == source, f"Conflicting price evidence for {name}."
        checked[name] = source
    return checked, HASH(raw)


def check_chart(market, sources, ticker):
    if ticker is None:
        return "daily-symbol-unresolved"
    assert re.fullmatch(r"[A-Z0-9-]+", ticker)
    name = f"{ticker}.json"
    item = sources.get(name, {"failures": ["not collected"]})
    if "failures" in item:
        return "daily-record-unavailable"
    url = urlsplit(item["url"])
    assert url.scheme == "https" and url.netloc in {"query1.finance.yahoo.com", "query2.finance.yahoo.com"}
    assert url.path == f"/v8/finance/chart/{ticker}" and parse_qs(url.query).get("interval") == ["1d"]
    CHECKED(market / name, item["sha256"])
    return None


def extension_actions(market, manifest, picked, symbols, endpoint, observed_through, price_rules):
    earliest = (date.fromisoformat(observed_through) + timedelta(days=1)).isoformat()
    if endpoint < earliest:
        return {}, {}, {}, {}
    last = (date.fromisoformat(endpoint) + timedelta(days=price_rules["postEndpointNasdaqHeadlineLookaheadDays"])).isoformat()
    sources = manifest["sources"]
    notices, checked = SEC["delisting_notices"](market, earliest, endpoint, {r["issuerId"] for r in picked})
    for name, spec in checked.items():
        assert spec == sources[name], name
    forms = manifest.get("form25", {})
    delistings, reviewed = FIVE["resolve_delistings"](
        market, notices, forms, price_rules["exchangeTransfers"], checked, classify_debt_titles=True)
    splits = {}
    for join in manifest.get("verifiedSplits", []):
        sid = join["securityId"]
        ticker = symbols.get(sid)
        if ticker is None or not earliest <= join["session"] <= endpoint:
            continue
        name = join["file"]
        assert Path(name).name == name
        source = sources[name]
        address = urlsplit(source["url"])
        assert address.scheme == "https" and address.netloc in {"www.sec.gov", "www.nasdaqtrader.com"}
        CHECKED(market / name, source["sha256"])
        session = date.fromisoformat(join["session"])
        effective = f"{session.strftime('%B')} {session.day}, {session.year}"
        assert join["issuerText"].strip() and join["ratioText"].strip()
        INTERIM["verify_notice"](market / name, "split", effective, join["issuerText"], join["ratioText"])
        ticker_splits = splits.setdefault(ticker, {})
        assert join["session"] not in ticker_splits and join["newPerOld"] > 0
        ticker_splits[join["session"]] = join["newPerOld"]
        checked[name] = source
    leads = defaultdict(list)
    for year in range(int(earliest[:4]), int(last[:4]) + 1):
        name = f"nasdaq-{year}.html"
        source = sources[name]
        assert source["url"] == f"{NASDAQ['ARCHIVE_URL']}&publish_year={year}"
        raw = CHECKED(market / name, source["sha256"])
        checked[name] = source
        for key, (published, title) in NASDAQ["alert_index"](raw, year).items():
            if not earliest <= published <= last:
                continue
            for ticker in set(NASDAQ["headline_symbols"](title)) & set(symbols.values()):
                resolved = any(join["securityId"] in symbols and symbols[join["securityId"]] == ticker
                               and key in join.get("resolvedNasdaqNotices", []) and join["session"] in splits.get(ticker, {})
                               and "split" in title.lower() for join in manifest.get("verifiedSplits", []))
                if not resolved:
                    leads[ticker].append({"id": key, "published": published})
    return leads, delistings, splits, {"sources": checked, "reviewedForm25": reviewed}


def price_from_prior_endpoint(row, start, endpoint, anchor, prior, funds, chart, leads, delistings, splits, rules):
    ticker, sid = row["ticker"], row["securityId"]
    if row["issuerId"] in delistings or leads.get(ticker):
        return None, "later-corporate-action-unresolved", {}
    first, second = (marks.get(sid) for marks in funds)
    if first is None or first != second:
        return None, "missing-or-conflicting-terminal-share-class-marks", {}
    closes, changes, reported = FIVE["chart_splits"](chart)
    observed = {day: ratio for day, ratio in reported.items() if start < day <= anchor}
    if (math.prod(observed.values()) != prior["splitFactor"]
            or set(day for day in changes if start < day <= anchor) != observed.keys()
            or not closes.get(start) or not closes.get(anchor)):
        return None, "original-share-scale-conflicts-with-prior-endpoint", {}
    implied = prior["actual"] * closes[start] / closes[anchor]
    if abs(implied - row["formationClose"]) > rules["maximumFormationPriceDisagreement"]:
        return None, "daily-price-conflicts-with-prior-endpoint", {}
    if endpoint == anchor and not math.isclose(float(first) * math.prod(observed.values()), prior["actual"]):
        return None, "terminal-fund-mark-conflicts-with-prior-endpoint", {}
    late = {day: ratio for day, ratio in splits.get(ticker, {}).items() if anchor < day <= endpoint}
    value, status, evidence = FIVE["marked_price"](chart, start, endpoint, row["formationClose"], float(first),
                                                    observed | late, rules["maximumFormationPriceDisagreement"])
    if status == "priced":
        evidence["priorVerifiedEndpoint"] = anchor
    return value, status, evidence


def prior_endpoint(registration, market, endpoint):
    if registration.get("screenActionsFromFormation"):
        assert registration["pastAnchor"] is None
        return registration["formation"], None, {}
    if "pastAnchor" not in registration:
        source = json.loads(CHECKED(ANCHOR_REPORT, ANCHOR_SHA256))
        window, = source["windows"]
        assert window["formation"] == registration["formation"] and window["horizon"] == 3
        assert window["terminal"] <= endpoint
        return window["terminal"], ANCHOR_SHA256, {r["securityId"]: r for r in window["outcomes"] if r["actual"] is not None}
    spec = registration["pastAnchor"]
    if spec is None:
        return READ(PRICE_RULES)["actionArchiveThrough"], None, {}
    original = json.loads(CHECKED(RESEARCH / spec["file"], spec["sha256"]))
    identity = registration["priorIdentity"]
    source = json.loads(CHECKED(market / identity["file"], identity["sha256"]))
    assert source["formation"] == original["formation"] == registration["formation"]
    assert original["forecastSha256"] == identity["sha256"]
    window, = [w for w in original["windows"] if w["years"] == spec["horizon"]]
    assert window["terminal"] <= endpoint
    identities = {r["ticker"]: r for r in source["included"]}
    anchors = {}
    for price in window["paired"]:
        row = identities[price["ticker"]]
        assert row["formationClose"] == price["formationClose"] and price["actual"] > 0
        anchors[row["securityId"]] = {"actual": price["actual"], "splitFactor": price["shareFactor"]}
    return window["terminal"], spec["sha256"], anchors


def origin_actions(market, manifest, picked, symbols, actions, registration):
    origin = registration.get("originActionCoverage")
    if origin is None:
        return set(), {}
    first, last = origin["screenFrom"], origin["screenThrough"]
    assert date.fromisoformat(first) == date.fromisoformat(registration["formation"]) + timedelta(days=1)
    assert last == origin["firstArchiveSession"]
    filings, checked = SEC["delisting_notices"](market, first, last, {r["issuerId"] for r in picked})
    for name, data in checked.items():
        assert manifest["sources"][name] == data
    suspects = {row["securityId"] for row in picked if row["issuerId"] in filings}
    by_symbol = defaultdict(set)
    for sid, ticker in symbols.items():
        by_symbol[ticker].add(sid)
        prior = actions.get(sid, {}).get("ticker")
        if prior:
            by_symbol[prior].add(sid)
    for year in range(int(first[:4]), int(last[:4]) + 1):
        file = f"nasdaq-{year}.html"
        source = manifest["sources"][file]
        assert source["url"] == f"{NASDAQ['ARCHIVE_URL']}&publish_year={year}"
        alerts = NASDAQ["alert_index"](CHECKED(market / file, source["sha256"]), year)
        checked[file] = source
        for published, title in alerts.values():
            if first <= published <= last:
                for ticker in NASDAQ["headline_symbols"](title):
                    suspects.update(by_symbol[ticker])
    return suspects, checked


def combination_comparison(path, rows, prices, ratio, registration, frozen, receipt_path=COMBINATION_FREEZE):
    source, forecasts, methods = combination_forecasts(path, rows, registration, frozen, receipt_path)
    return trial_statistics(source, forecasts, methods, prices, ratio, registration)


def combination_forecasts(path, rows, registration, frozen, receipt_path=COMBINATION_FREEZE):
    receipt = READ(receipt_path)
    raw = json.loads(CHECKED(path, receipt["objects"]["report.json"]))
    assert raw["registrationSha256"] == receipt["registrationSha256"]
    trial = raw["forwardForecasts"]
    assert trial["originalForecastSha256"] == frozen["objects"]["forecast.json"]
    assert (trial["formation"], trial["terminal"], trial["horizon"]) == (
        registration["formation"], registration["terminal"], registration["scoreHorizon"])
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) < datetime.fromisoformat(registration["terminalCloseUtc"])
    h = str(trial["horizon"])
    forecasts = {r["securityId"]: r for r in trial["rows"]}
    eligible = [r for r in rows if r["eligible"]]
    assert len(trial["rows"]) == len(forecasts) == len(eligible)
    paired = []
    methods = tuple(trial["forecasts"])
    for base in eligible:
        new = forecasts[base["securityId"]]
        assert all(new[key] == base[key] for key in ("issuerId", "price", "weight"))
        assert all(new["forecasts"][h][key] == base["forecasts"][h][key]
                   for key in registration["comparisons"]["methods"])
        paired.append(base | {"forecasts": new["forecasts"]})
    return receipt["objects"]["report.json"], paired, methods


def durable_earnings_comparison(path, rows, prices, ratio, reg, frozen):
    source, forecasts, methods = durable_earnings_forecasts(path, rows, reg, frozen)
    return trial_statistics(source, forecasts, methods, prices, ratio, reg)


def durable_earnings_forecasts(path, rows, reg, frozen, *, transfer=False):
    if transfer:
        receipt = READ(RESEARCH / "fair-value-broad-earnings-errors-receipt.json")
        forecast_file = "earnings-forecasts.json"
    else:
        receipt = READ(RESEARCH / "fair-value-durable-earnings-freeze.json")
        forecast_file = "forecast.json"
    digest = receipt["objects"][forecast_file]
    report = json.loads(CHECKED(path, digest))
    assert report["registrationSha256"] == receipt["registrationSha256"]
    formation, horizon = reg["formation"], reg["scoreHorizon"]
    assert receipt["evaluations"][formation] == {"terminal": reg["terminal"], "horizon": horizon}
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
    cohort = report["cohorts"][formation]
    assert cohort["sourceForecastSha256"] == frozen["objects"]["forecast.json"]
    healthy = [row for row in rows if row["eligible"]]
    assert set(cohort["rows"]) == {r["securityId"] for r in healthy}
    h = str(horizon)
    paired = []
    for base in healthy:
        new = cohort["rows"][base["securityId"]]
        assert all(new[key] == base[key] for key in ("issuerId", "price", "weight"))
        predicted = new["horizons"][h]["prices"]
        assert all(base["forecasts"][h][method] == predicted[method] for method in predicted.keys() & base["forecasts"][h].keys())
        paired.append(base | {"forecasts": {h: predicted}})
    methods = tuple(paired[0]["forecasts"][h])
    return digest, paired, methods


def multiple_convergence_comparison(path, rows, prices, ratio, reg, frozen):
    source, forecasts, methods = multiple_convergence_forecasts(path, rows, reg, frozen)
    return trial_statistics(source, forecasts, methods, prices, ratio, reg)


def multiple_convergence_forecasts(path, rows, reg, frozen):
    receipt = READ(RESEARCH / "fair-value-multiple-convergence-freeze.json")
    source = receipt["objects"]["report.json"]
    report = json.loads(CHECKED(path, source))
    registration = CHECKED(RESEARCH / "fair-value-multiple-convergence-registration.json", receipt["registrationSha256"])
    assert report["registrationSha256"] == receipt["registrationSha256"]
    formation, terminal, horizon = reg["formation"], reg["terminal"], reg["scoreHorizon"]
    trial = report["frozenForecasts"][formation]
    assert (trial["formation"], trial["terminal"], trial["horizon"]) == (formation, terminal, horizon)
    assert trial["sourceForecastSha256"] == frozen["objects"]["forecast.json"]
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
    healthy = [row for row in rows if row["eligible"]]
    assert set(trial["rows"]) == {r["securityId"] for r in healthy}
    methods = tuple(json.loads(registration)["methods"])
    h, candidates = str(horizon), []
    for base in healthy:
        new = trial["rows"][base["securityId"]]
        assert all(new[key] == base[key] for key in ("issuerId", "price", "weight"))
        predicted = new["forecasts"]
        assert set(predicted) == set(methods)
        assert all(base["forecasts"][h][key] == predicted[key] for key in predicted.keys() & base["forecasts"][h].keys())
        candidates.append(base | {"forecasts": {h: predicted}})
    return source, candidates, methods


def trial_statistics(source, rows, methods, prices, ratio, reg):
    summaries = {str(cut): BROAD["matched_metrics"]([row for row in rows if row["weight"] >= cut],
                                                  prices, reg["scoreHorizon"], ratio, methods=methods)
                 for cut in reg["comparisons"]["marketCapCuts"]}
    return {"sourceSha256": source, "comparisons": summaries}


def common_forecasts(directory, rows, reg, frozen):
    h = str(reg["scoreHorizon"])
    healthy = {row["securityId"]: row for row in eligible_rows({"rows": rows}, reg) if row["eligible"]}
    methods = list(reg["comparisons"]["methods"])
    forecasts = {sid: {method: row["forecasts"][h][method] for method in methods} for sid, row in healthy.items()}
    trials = {}
    if reg["formation"] in ("2020-03-31", "2021-12-31"):
        trials["durableEarnings"] = durable_earnings_forecasts(directory / "durable-earnings.json", rows, reg, frozen)
        trials["multipleConvergence"] = multiple_convergence_forecasts(directory / "multiple-convergence.json", rows, reg, frozen)
    elif reg["formation"] in ("2020-01-31", "2021-06-30") and (transferred := directory / "durable-earnings-transfer.json").is_file():
        trials["durableEarnings"] = durable_earnings_forecasts(transferred, rows, reg, frozen, transfer=True)
    if reg["formation"] == "2021-12-31":
        trials["combination"] = combination_forecasts(directory / "combination.json", rows, reg, frozen)
        trials["cappedBlend"] = combination_forecasts(directory / "capped-blend.json", rows, reg, frozen, CAPPED_FREEZE)
    if (reinvestment := directory / "reinvestment-forecasts.json").is_file():
        trial = runpy.run_path(str(SCRIPTS / "valuation-research-reinvestment-forecast.py"))
        trials["reinvestmentGrowth"] = trial["forward_forecasts"](reinvestment, rows, reg, frozen)
    sources = {"originalForecast": frozen["objects"]["forecast.json"]}
    for name, (source, predictions, declared) in trials.items():
        assert {row["securityId"] for row in predictions} == healthy.keys(), name
        sources[name] = source
        for row in predictions:
            current = forecasts[row["securityId"]]
            for method in declared:
                price = row["forecasts"][h][method]
                if method in current:
                    assert math.isclose(current[method], price, rel_tol=1e-12), (name, row["securityId"], method)
                else:
                    current[method] = price
        methods.extend(method for method in declared if method not in methods)
    common = [row | {"forecasts": {h: forecasts[sid]}} for sid, row in healthy.items()]
    return sources, common, methods


def common_comparison(sources, rows, methods, prices, ratio, reg, *, weight_company_calls=False, compare_threshold_calls=False):
    engine = runpy.run_path(str(SCRIPTS / "valuation-research-operating-model-comparison.py"))
    reference = READ(BROAD["V"]["CALLS"]["REGISTRATION"])
    discount, horizon = reference["minimumDiscount"], reg["scoreHorizon"]
    rate, h = reference["benchmarkRates"][0], str(horizon)
    cutoff = (1 + rate) ** horizon / (1 - discount)
    controls = (*engine["CONTROLS"], "equalBlendCappedAt40Pct") if "equalBlendCappedAt40Pct" in methods else engine["CONTROLS"]
    comparisons = trial_statistics(sources["originalForecast"], rows, methods, prices, ratio, reg)["comparisons"]
    all_outcomes = [{"name": row["ticker"], "securityId": row["securityId"], "issuerId": row["issuerId"],
                     "weight": row["weight"], "price": row["price"],
                     "indexRatio": ratio, "forecasts": row["forecasts"][h], "observed": prices[row["securityId"]]["observed"][h]}
                    for row in rows]
    decision = runpy.run_path(str(SCRIPTS / "valuation-research-forward-decision.py")) if compare_threshold_calls else None
    if decision:
        registered, _ = decision["plan"]()
        assert (rate, discount) == (registered["benchmarkRate"], registered["discount"])
        candidate, prior = registered["candidate"], registered["priorModel"]
        assert {candidate, prior} <= set(methods)
    for cap in reg["comparisons"]["marketCapCuts"]:
        outcomes = [row for row in all_outcomes if row["weight"] >= cap]
        paired = [row for row in outcomes if row["observed"] is not None]
        unresolved = [row for row in outcomes if row["observed"] is None]
        check = engine["qualification"](paired, methods, horizon, rate, discount)
        report = comparisons[str(cap)]
        assert report["matched"] == len(paired) and report["forecastable"] == len(outcomes)
        if paired:
            assert report["majorIndexWinners"] == check["winners"]
        if outcomes:
            report["unresolvedOutcomeBounds"] = engine["coverage_bounds"](
                [{"formation": reg["formation"], "paired": paired, "unresolved": unresolved}],
                methods, cutoff, check["byModel"], check["winners"], controls)
        if decision:
            selections = decision["selections"](outcomes, (candidate, prior), cutoff)
            report["thresholdCallDifferenceVersusPrior"] = decision["net_hit_bounds"](
                outcomes, selections, candidate, prior, discount)
    result = {"methods": methods, "sources": sources, "comparisons": comparisons}
    if weight_company_calls:
        weights = RESEARCH / "fair-value-capital-weighted-calls-registration.json"
        weight_rules = READ(weights)
        assert datetime.fromisoformat(weight_rules["registeredAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
        cuts = weight_rules["capitalizationCutsUsd"]
        result["capitalWeightedCallSensitivity"] = {"registrationSha256": HASH(weights.read_bytes()),
            "capitalizationCuts": {str(cap): engine["capital_weighted_calls"](
                [[row for row in all_outcomes if row["weight"] >= cap]], methods, horizon, rate, discount) for cap in cuts}}
    return result


def outcome_spec(reg, registration_hash, horizon, rehearsal_path):
    if rehearsal_path:
        rehearsal = READ(rehearsal_path)
        assert rehearsal["formationRegistrationSha256"] == registration_hash
        assert rehearsal["formation"] == reg["formation"] and rehearsal["horizon"] == horizon < reg["scoreHorizon"]
        outcome = rehearsal["outcome"]
        assert reg["formation"] < outcome["close"] < reg["terminal"]
        return outcome
    registered_outcomes = reg["comparisons"].get("outcomes")
    outcomes = registered_outcomes if isinstance(registered_outcomes, dict) else READ(EARLIER)["outcomes"]
    return outcomes[str(horizon)]


def score(forecast, actions_file, market, horizon, ledger=None, combination=None, capped=None,
          *, registration_path=REGISTRATION, freeze_path=FREEZE, durable_earnings=None, multiple_convergence=None,
          all_frozen=None, rehearsal_path=None, forward_styles=None, earnings_inputs=None, recovered_balance=None,
          ranking_input=None):
    reg = READ(registration_path)
    registration_hash = HASH(registration_path.read_bytes())
    spec = outcome_spec(reg, registration_hash, horizon, rehearsal_path)
    endpoint = spec["close"]
    close = datetime.fromisoformat(endpoint + "T16:00:00").replace(tzinfo=FIVE["ZONE"])
    if datetime.now(timezone.utc) <= close:
        raise ValueError(f"The {horizon}-year close on {endpoint} has yet to mature.")
    if (combination or capped) and (horizon != 5 or reg["formation"] != "2021-12-31"):
        raise ValueError("The combination freezes are registered for five years.")
    if durable_earnings and horizon != reg["scoreHorizon"]:
        raise ValueError("The durable earnings comparison is registered for the primary horizon.")
    if multiple_convergence and horizon != reg["scoreHorizon"]:
        raise ValueError("The multiple convergence comparison is registered for the primary horizon.")
    if all_frozen and horizon != reg["scoreHorizon"]:
        raise ValueError("The common frozen comparison is registered for the primary horizon.")
    if forward_styles and (not all_frozen or rehearsal_path):
        raise ValueError("The forward style comparison requires the registered primary trials.")
    freeze = READ(freeze_path)
    assert freeze["registrationSha256"] == registration_hash
    if horizon == reg["scoreHorizon"]:
        assert endpoint == reg["terminal"]
        assert datetime.fromisoformat(reg["terminalCloseUtc"]) == close
        assert datetime.fromisoformat(freeze["frozenAtUtc"]) < close
        check_custody(ledger, reg["formation"], endpoint)
    if rehearsal_path:
        check_custody(ledger, reg["formation"], endpoint)
    book = json.loads(CHECKED(forecast, freeze["objects"]["forecast.json"]))
    assert book["registrationSha256"] == freeze["registrationSha256"] and book["formation"] == reg["formation"]
    start = book["formation"]
    price_rules = READ(PRICE_RULES)
    data = CHECKED(actions_file, price_rules["actionHistorySha256"])
    archive = json.loads(gzip.decompress(data))
    actions = {r["securityId"]: r for r in archive["rows"]}
    assert len(actions) == len(archive["rows"])
    picked = eligible_rows(book, reg)
    if recovered_balance:
        recovery = runpy.run_path(str(SCRIPTS / "valuation-research-recover-balance.py"))
        recovered = recovery["checked_forward"](recovered_balance, picked, reg, freeze, horizon, endpoint, rehearsal_path)
    frozen_trials = common_forecasts(all_frozen, picked, reg, freeze) if all_frozen else None
    if forward_styles:
        style = runpy.run_path(str(SCRIPTS / "valuation-research-forward-style.py"))
        verified_styles = style["reviewed_forecasts"](forward_styles, frozen_trials[1], reg, freeze)
    manifest_path = market / "source-manifest.json"
    manifest = READ(manifest_path)
    if "capture" in manifest and not manifest["capture"]["complete"]:
        raise ValueError("The terminal market evidence collection is incomplete.")
    symbols, sources = manifest["symbols"], manifest["sources"]
    sources, fund_receipt_sha = attach_fund_sources(market, sources, start, registration_hash, spec)
    assert symbols.keys() <= {r["securityId"] for r in picked}
    assert len(set(symbols.values())) == len(symbols)
    funds = price_sources(market, sources, spec["reportDate"], spec["funds"])
    assert sources["sp500.csv"]["url"] == FRED_URL
    CHECKED(market / "sp500.csv", sources["sp500.csv"]["sha256"])
    index = BROAD["V"]["market_closes"](market / "sp500.csv")
    assert all(math.isfinite(index[day]) and index[day] > 0 for day in (start, endpoint))
    ratio = index[endpoint] / index[start]
    anchor, anchor_sha, previously_priced = prior_endpoint(reg, market, endpoint)
    screened_from_formation = reg.get("screenActionsFromFormation", False)
    if screened_from_formation:
        assert "capture" in manifest
        capture = manifest["capture"]
        assert (capture["formation"], capture["formationRegistrationSha256"], capture["terminal"], capture["horizon"]) == (
            start, registration_hash, endpoint, horizon)
        for notice in reg["formationActionSplits"]:
            assert notice["split"] in manifest["verifiedSplits"]
            assert manifest["sources"][notice["split"]["file"]] == notice["source"]
    archived_through = start if screened_from_formation else price_rules["actionArchiveThrough"]
    suspects, origin_sources = origin_actions(market, manifest, picked, symbols, actions, reg)
    leads, delistings, splits, action_evidence = extension_actions(
        market, manifest, picked, symbols, endpoint, anchor, price_rules)
    leads_after_archive = {ticker: [item for item in stamps if item["published"] > archived_through]
                           for ticker, stamps in leads.items()}
    splits_after_archive = {ticker: {day: ratio for day, ratio in reported.items()
                                     if day > archived_through}
                            for ticker, reported in splits.items()}
    rows, checked_prices, cases = [], {}, []
    k = str(horizon)
    for row in picked:
        sid = row["securityId"]
        ticker = symbols.get(sid)
        rows.append(row | {"ticker": ticker or sid})
        status = check_chart(market, sources, ticker)
        if status is None:
            quoted = row | {"ticker": ticker}
            value, status, evidence = FIVE["price"](
                quoted, start, endpoint, price_rules, market, funds, actions, {ticker: sources[ticker + ".json"]},
                leads_after_archive, delistings, splits_after_archive, screened_from_formation=screened_from_formation)
            if sid in suspects or status.startswith("unresolved-original-class-history"):
                if sid in suspects:
                    value, status, evidence = None, "unresolved-action-before-june-2020", {}
                if sid in previously_priced:
                    prior = previously_priced[sid]
                    value, status, evidence = price_from_prior_endpoint(
                        quoted, start, endpoint, anchor, prior, funds, market / f"{ticker}.json",
                        leads, delistings, splits, price_rules)
        else:
            value, evidence = None, {}
        checked_prices[sid] = {"formationClose": row["price"], "marketCap": row["weight"], "observed": {k: value}}
        cases.append({"securityId": sid, "ticker": ticker, "issuerName": row["name"], "healthy": row["eligible"],
                      "status": status, "observedPrice": value} | evidence)
    compare = {}
    for cut in reg["comparisons"]["marketCapCuts"]:
        group = [row for row in rows if row["weight"] >= cut]
        compare[str(cut)] = {label: BROAD["matched_metrics"](subset, checked_prices, horizon, ratio,
                                                              methods=tuple(reg["comparisons"]["methods"]))
                             for label, subset in (("beforeHealthScreen", group),
                                                   ("healthy", [row for row in group if row["eligible"]]))}
    result = {"formation": start, "terminal": endpoint, "horizon": horizon,
              "scope": "matured development rehearsal" if horizon != reg["scoreHorizon"] else "frozen prospective outcome comparison",
              "priceEvidence": "Original-class fund prices and daily close ratios with corporate-action screening",
              "formationRegistrationSha256": freeze["registrationSha256"], "forecastSha256": freeze["objects"]["forecast.json"],
              "marketInputManifestSha256": HASH(manifest_path.read_bytes()), "actionHistorySha256": price_rules["actionHistorySha256"],
              "priorVerifiedEndpointSha256": anchor_sha,
              "statusCounts": dict(Counter(r["status"] for r in cases)),
              "comparisons": compare, "cases": cases, "tail": action_evidence}
    if origin_sources:
        result["originActionSources"] = origin_sources
    if fund_receipt_sha:
        result["fundInputReceiptSha256"] = fund_receipt_sha
    if combination:
        result["frozenCombinationComparison"] = combination_comparison(combination, rows, checked_prices, ratio, reg, freeze)
    if capped:
        result["frozenCappedComparison"] = combination_comparison(capped, rows, checked_prices, ratio, reg, freeze, CAPPED_FREEZE)
    if durable_earnings:
        result["frozenDurableEarningsComparison"] = durable_earnings_comparison(durable_earnings, rows, checked_prices, ratio, reg, freeze)
    if multiple_convergence:
        result["frozenMultipleConvergenceComparison"] = multiple_convergence_comparison(multiple_convergence, rows, checked_prices, ratio, reg, freeze)
    if frozen_trials:
        sources, forecasts, methods = frozen_trials
        common = [row | {"ticker": symbols.get(row["securityId"], row["securityId"])} for row in forecasts]
        result["commonFrozenComparison"] = common_comparison(sources, common, methods, checked_prices, ratio, reg,
                                                              weight_company_calls=True, compare_threshold_calls=True)
        if forward_styles:
            stress = all_frozen / "stress-forecasts.json"
            ranges = all_frozen / "range-dispersion.json"
            result["forwardStyleComparison"] = style["evaluate"](verified_styles, reg, checked_prices, ratio, symbols,
                                                                 stress if stress.is_file() else None,
                                                                 ranges if ranges.is_file() else None,
                                                                 include_size_bounds=rehearsal_path is None)
    if rehearsal_path:
        result["rehearsalRegistrationSha256"] = HASH(rehearsal_path.read_bytes())
        methods = tuple(reg["comparisons"]["methods"])
        healthy = [row for row in rows if row["eligible"]]
        sources = {"originalForecast": freeze["objects"]["forecast.json"]}
        result["commonFrozenComparison"] = common_comparison(sources, healthy, methods, checked_prices, ratio,
                                                              reg | {"scoreHorizon": horizon})
    if earnings_inputs:
        earnings = runpy.run_path(str(SCRIPTS / "valuation-research-company-earnings.py"))
        result["operatingEarningsReadout"] = earnings["report"](earnings_inputs, market, manifest, rows, cases, reg,
                                                               freeze, horizon, endpoint)
    if recovered_balance:
        result["recoveredHealthComparison"] = recovery["forward_readout"](
            recovered, checked_prices, ratio, reg, horizon, symbols, common_comparison, include_gain_capture=rehearsal_path is None)
        if ranking_input:
            ranking = recovery["ranking_formation"](recovered, horizon, reg["formation"], endpoint, checked_prices, ratio)
            ranking_input.write_text(json.dumps(ranking, allow_nan=False))
        if all_frozen and rehearsal_path is None:
            largest = runpy.run_path(str(SCRIPTS / "valuation-research-largest-company.py"))
            result["largestCompanyComparison"] = largest["forward_score"](recovered, reg, checked_prices, ratio, symbols)
        if all_frozen and rehearsal_path is None and horizon == 5:
            calibration = runpy.run_path(str(SCRIPTS / "valuation-research-era-calibration.py"))
            result["eraCalibration"] = calibration["forward_score"](
                calibration["checked_forward"](recovered, reg, horizon), checked_prices, ratio)
        growth_comparison = margin_comparison = None
        if all_frozen and (scenarios := all_frozen / "growth-scenarios.json").is_file():
            trial = runpy.run_path(str(SCRIPTS / "valuation-research-growth-scenarios.py"))
            growth_comparison = trial["checked_forward"](scenarios, recovered, reg, freeze, horizon)
            result["growthScenarioComparison"] = recovery["forward_readout"](
                growth_comparison, checked_prices, ratio, reg, horizon, symbols, common_comparison, include_gain_capture=True)
        if all_frozen and (margins := all_frozen / "incremental-margin.json").is_file():
            trial = runpy.run_path(str(SCRIPTS / "valuation-research-incremental-margin.py"))
            margin_comparison = trial["checked_forward"](margins, recovered, reg, freeze, horizon)
            result["incrementalMarginComparison"] = recovery["forward_readout"](
                margin_comparison, checked_prices, ratio, reg, horizon, symbols, common_comparison, include_gain_capture=True)
        if growth_comparison is not None:
            if margin_comparison is not None:
                attribution = runpy.run_path(str(SCRIPTS / "valuation-research-challenger-error-attribution.py"))
                result["companyErrorAttribution"] = attribution["forward"](
                    growth_comparison, margin_comparison, checked_prices, ratio, reg, horizon)
                industry = runpy.run_path(str(SCRIPTS / "valuation-research-company-industry-errors.py"))
                result["companyIndustryErrors"] = industry["forward"](
                    recovered, growth_comparison, margin_comparison, checked_prices, ratio, reg, horizon)
            else:
                attribution = runpy.run_path(str(SCRIPTS / "valuation-research-company-error-attribution.py"))
                result["companyErrorAttribution"] = attribution["forward"](growth_comparison, checked_prices, ratio, reg, horizon)
    return result


def preflight(directory, forecast, actions, reg_path, freeze_path, forward_styles=None, earnings_inputs=None, recovered_balance=None,
              ranking_input=None):
    reg, freeze = READ(reg_path), READ(freeze_path)
    assert HASH(reg_path.read_bytes()) == freeze["registrationSha256"]
    close = datetime.fromisoformat(reg["terminalCloseUtc"])
    assert datetime.fromisoformat(freeze["frozenAtUtc"]) < close
    book = json.loads(CHECKED(forecast, freeze["objects"]["forecast.json"]))
    assert book["registrationSha256"] == freeze["registrationSha256"]
    assert (book["formation"], book["terminal"]) == (reg["formation"], reg["terminal"])
    action_hash = READ(PRICE_RULES)["actionHistorySha256"]
    CHECKED(actions, action_hash)
    sources, common, methods = common_forecasts(directory, eligible_rows(book, reg), reg, freeze)
    report = {"formation": reg["formation"], "terminal": reg["terminal"], "horizon": reg["scoreHorizon"],
              "terminalCloseUtc": reg["terminalCloseUtc"], "healthyCompanies": len(common), "methods": methods,
              "sources": sources | {"historicalActions": action_hash},
              "outcomeCloseHasPassed": datetime.now(timezone.utc) > close}
    if forward_styles:
        style = runpy.run_path(str(SCRIPTS / "valuation-research-forward-style.py"))
        stress = directory / "stress-forecasts.json"
        ranges = directory / "range-dispersion.json"
        report["forwardStyles"] = style["preflight"](forward_styles, common, reg, freeze,
                                                     stress if stress.is_file() else None, ranges if ranges.is_file() else None)
    if earnings_inputs:
        earnings = runpy.run_path(str(SCRIPTS / "valuation-research-company-earnings.py"))
        _, receipt, forecasts, digest = earnings["checked_forecasts"](
            earnings_inputs, reg["formation"], reg["scoreHorizon"], freeze, common)
        assert datetime.fromisoformat(receipt["frozenAtUtc"]) < close
        report["operatingEarningsReadout"] = {"registrationSha256": receipt["registrationSha256"],
                                              "forecastSha256": digest, "eligibleCompanies": len(forecasts)}
    if recovered_balance:
        recovery = runpy.run_path(str(SCRIPTS / "valuation-research-recover-balance.py"))
        recovered = recovery["checked_forward"](
            recovered_balance, eligible_rows(book, reg), reg, freeze, reg["scoreHorizon"], reg["terminal"])
        report["recoveredHealthComparison"] = recovered[2]
        if ranking_input:
            ranking = recovery["ranking_formation"](recovered, reg["scoreHorizon"], reg["formation"], reg["terminal"])
            ranking_input.write_text(json.dumps(ranking, allow_nan=False))
        if forward_styles:
            largest = runpy.run_path(str(SCRIPTS / "valuation-research-largest-company.py"))
            report["largestCompanyComparison"] = largest["forward_inputs"](recovered, reg)[3]
        if forward_styles and reg["scoreHorizon"] == 5:
            calibration = runpy.run_path(str(SCRIPTS / "valuation-research-era-calibration.py"))
            report["eraCalibration"] = calibration["checked_forward"](recovered, reg, reg["scoreHorizon"])[3]
        gains = runpy.run_path(str(SCRIPTS / "valuation-research-capital-upside-shortlist.py"))
        report["shortlistGainReadout"] = gains["forward_preflight"](reg)
        if (scenarios := directory / "growth-scenarios.json").is_file():
            trial = runpy.run_path(str(SCRIPTS / "valuation-research-growth-scenarios.py"))
            _, _, report["growthScenarioComparison"] = trial["checked_forward"](
                scenarios, recovered, reg, freeze, reg["scoreHorizon"])
            attribution = runpy.run_path(str(SCRIPTS / "valuation-research-company-error-attribution.py"))
            report["companyErrorAttribution"] = attribution["forward_preflight"](reg)
        if (margins := directory / "incremental-margin.json").is_file():
            trial = runpy.run_path(str(SCRIPTS / "valuation-research-incremental-margin.py"))
            _, _, report["incrementalMarginComparison"] = trial["checked_forward"](
                margins, recovered, reg, freeze, reg["scoreHorizon"])
            if "growthScenarioComparison" in report:
                attribution = runpy.run_path(str(SCRIPTS / "valuation-research-challenger-error-attribution.py"))
                report["companyErrorAttribution"] = attribution["forward_preflight"](reg)
                industry = runpy.run_path(str(SCRIPTS / "valuation-research-company-industry-errors.py"))
                report["companyIndustryErrors"] = industry["forward_preflight"](recovered, reg)[1]
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("horizon", type=int, choices=(3, 5, 7))
    for name in ("forecast", "actions"):
        parser.add_argument(name, type=Path)
    parser.add_argument("market", type=Path, nargs="?")
    parser.add_argument("--ledger", type=Path)
    parser.add_argument("--combination", type=Path, help="restored report.json with the frozen blend forecasts")
    parser.add_argument("--capped", type=Path, help="restored report.json with the capped blend forecasts")
    parser.add_argument("--durable-earnings", type=Path, help="restored forecast.json with the durable earnings forecasts")
    parser.add_argument("--multiple-convergence", type=Path, help="restored report.json with the frozen exit-multiple sensitivity")
    parser.add_argument("--all-frozen", type=Path, help="directory of restored frozen trial reports")
    parser.add_argument("--forward-styles", type=Path, help="restored prospective operating-company style forecasts")
    parser.add_argument("--earnings-inputs", type=Path, help="restored operating earnings forecasts and original financials")
    parser.add_argument("--recovered-balance", type=Path, help="restored forecasts on the wider operating-company roster")
    parser.add_argument("--ranking-input", type=Path, help="write verified wider-roster input for the ranking readout")
    parser.add_argument("--preflight", action="store_true", help="check the original freeze and common forecasts before opening outcomes")
    parser.add_argument("--rehearsal", type=Path, help="separate registration for a shorter matured endpoint")
    parser.add_argument("--registration", type=Path, default=REGISTRATION)
    parser.add_argument("--freeze-receipt", type=Path, default=FREEZE)
    args = parser.parse_args()
    if args.ranking_input and not args.recovered_balance:
        parser.error("the ranking readout requires the restored wider-roster forecast")
    if args.preflight:
        if not args.all_frozen:
            parser.error("--preflight requires --all-frozen")
        report = preflight(args.all_frozen, args.forecast, args.actions, args.registration, args.freeze_receipt,
                           args.forward_styles, args.earnings_inputs, args.recovered_balance, args.ranking_input)
    else:
        if args.market is None:
            parser.error("the market evidence directory is required for scoring")
        report = score(args.forecast, args.actions, args.market, args.horizon, args.ledger, args.combination, args.capped,
                       registration_path=args.registration, freeze_path=args.freeze_receipt, durable_earnings=args.durable_earnings,
                       multiple_convergence=args.multiple_convergence, all_frozen=args.all_frozen, rehearsal_path=args.rehearsal,
                       forward_styles=args.forward_styles, earnings_inputs=args.earnings_inputs,
                       recovered_balance=args.recovered_balance, ranking_input=args.ranking_input)
    print(json.dumps(report, indent=2, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
