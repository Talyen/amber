"""Replay missing operating-company health evidence from original inline SEC filings."""

import argparse
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
import json
import math
from pathlib import Path
import re
import runpy
from statistics import fmean
from urllib.parse import urlsplit

from lxml import html

SCRIPTS = Path(__file__).resolve().parent
FORM = runpy.run_path(str(SCRIPTS / "valuation-research-public-fair-value-formation.py"))
BROAD = FORM["BROAD"]
READ, HASH, ECON = (BROAD[key] for key in ("READ", "HASH", "ECONOMICS"))
CAP_FORECAST = runpy.run_path(str(SCRIPTS / "valuation-research-enterprise-multiple.py"))["capped"]
RESEARCH = SCRIPTS.parent / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-recover-balance-registration.json"
RECEIPT = RESEARCH / "fair-value-recover-balance-receipt.json"
FORWARD_REGISTER = RESEARCH / "fair-value-recover-balance-forward-registration.json"
GAAP = "us-gaap:"
CASH = "CashAndCashEquivalentsAtCarryingValue"
RESTRICTED_CASH = "cashcashequivalentsrestrictedcashandrestrictedcashequivalents"
NONDEBT = ("AccountsPayableCurrent", "AccountsPayableNoncurrent", "ContractWithCustomerLiabilityCurrent",
           "ContractWithCustomerLiabilityNoncurrent", "IncomeTaxesPayable", "DeferredIncomeTaxLiabilitiesNet",
           "OperatingLeaseLiabilityCurrent", "OperatingLeaseLiabilityNoncurrent")
CAPPED = "equalBlendCappedAt40Pct"
METHODS = (CAPPED, "upsideProtected", "growthAtReasonablePrice", "fixed8", "fixed10")


def qualified_contexts(tree, cik, end):
    return {context.get("id") for context in tree.iter("xbrli:context")
            if [e.text for e in context.iter("xbrli:instant")] == [end]
            and all(context.find(".//" + excluded) is None for excluded in ("xbrli:segment", "xbrli:scenario"))
            and [e.text.zfill(10) for e in context.iter("xbrli:identifier")] == [cik]}


def number(element):
    value = "".join("".join(element.itertext()).split()).replace(",", "")
    if value in {"-", "–", "\u2014"} and element.get("format", "").split(":")[-1] in {"zerodash", "fixed-zero"}:
        return 0
    if not re.fullmatch(r"\d+(?:\.\d+)?", value) or not re.fullmatch(r"-?\d{1,2}", element.get("scale", "0")):
        return None
    sign = element.get("sign")
    if sign not in {None, "-"}:
        return None
    result = Decimal(value).scaleb(int(element.get("scale", "0")))
    return int(result) * (-1 if sign else 1) if result == int(result) else None


def report_date(value):
    for pattern in ("%Y-%m-%d", "%m/%d/%Y", "%B %d, %Y", "%b %d, %Y"):
        try:
            return datetime.strptime(value, pattern).date().isoformat()
        except ValueError:
            continue
    return None


def original_facts(raw, cik, end, form):
    tree = html.fromstring(raw)
    documents = defaultdict(set)
    for element in tree.iter("ix:nonnumeric"):
        name = element.get("name", "").lower()
        if name.startswith("dei:"):
            documents[name].add(" ".join("".join(element.itertext()).split()))
    if documents["dei:documenttype"] != {form} or {report_date(value) for value in documents["dei:documentperiodenddate"]} != {end}:
        return None
    contexts = qualified_contexts(tree, cik, end)
    units = {unit.get("id") for unit in tree.iter("xbrli:unit")
             if [e.text for e in unit.iter("xbrli:measure")] == ["iso4217:USD"]}
    facts = defaultdict(set)
    tables = defaultdict(list)
    for element in tree.iter("ix:nonfraction"):
        name = element.get("name", "").lower()
        if not name or element.get("contextref") not in contexts or element.get("unitref") not in units:
            continue
        value = number(element)
        if value is None:
            continue
        tag = name.removeprefix(GAAP)
        if name.startswith(GAAP):
            facts[tag].add(value)
        table = next(element.iterancestors("table"), None)
        row = next(element.iterancestors("tr"), None)
        if table is not None and row is not None:
            tables[table].append((row, tag, value))
    return facts, [items for items in tables.values() if {"assets", "liabilitiesandstockholdersequity"}
                   <= {tag for _, tag, _ in items}]


def cash_selections(rows):
    selected = {}
    for line, tag, value in rows:
        if tag == RESTRICTED_CASH:
            cells = line.xpath("./td")
            label = " ".join(cells[0].text_content().lower().split()) if cells else ""
            if label in {"cash and cash equivalents", "cash and equivalents"}:
                # The visible asset line identifies unrestricted cash. A
                # cash-flow statement tag alone could include restricted cash.
                selected.setdefault(CASH.lower(), set()).add(value)
    return selected


def exact_balance(facts, rows, filing):
    tags = {tag for family in ECON["VERIFIED_DEBT_TAGS"].values() for tag in family}
    statement = defaultdict(set)
    for _, tag, value in rows:
        statement[tag].add(value)
    if "debtcurrent" not in statement and "debtlongtermandshorttermcombinedamount" not in facts and not (
            {"longtermdebtcurrent", "shorttermborrowings"} <= statement.keys()):
        return None
    cash = cash_selections(rows)
    inputs = {tag: {"units": {"USD": [{"val": amount, "accn": filing["accession"],
                                      "end": filing["reportDate"], "filed": filing["filed"]}]}}
              for tag in tags if len(values := statement.get(tag.lower()) or cash.get(tag.lower())
                                     or facts.get(tag.lower(), set())) == 1 for amount in values}
    known_cash = CASH in inputs
    if not known_cash:
        # Gross debt is an upper bound if no unrestricted cash can be proved.
        inputs[CASH] = {"units": {"USD": [{"val": 0, "accn": filing["accession"],
                                         "end": filing["reportDate"], "filed": filing["filed"]}]}}
    balance = ECON["verified_balance"](inputs, filing | {"end": filing["reportDate"]})
    if balance:
        return {key: balance[key] for key in ("netDebt", "reportedDebt", "liquidAssets", "sourceTags")} | {
            "recognizedCash": known_cash}
    return None


def upper_bound(rows, facts):
    # Only deduct components on separate balance-sheet lines. An unclassified
    # liability remains in the bound, even when it probably is not borrowing.
    tags = defaultdict(list)
    for line, tag, value in rows:
        tags[tag].append((line, value))

    def unique(*choices):
        values = {entry for tag in choices for entry in tags[tag.lower()]}
        if len(values) == 1:
            return next(iter(values))
        return None, None

    last_asset, assets = unique("Assets")
    last_balance, total = unique("LiabilitiesAndStockholdersEquity")
    order = list(dict.fromkeys(line for line, _, _ in rows))
    _, liabilities = unique("Liabilities")
    if liabilities is None:
        current_line, current = unique("LiabilitiesCurrent")
        _, noncurrent = unique("LiabilitiesNoncurrent")
        if current is not None and noncurrent is not None:
            liabilities = current + noncurrent
        else:
            equity_line, equity = unique("StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest")
            if equity is None:
                _, parent = unique("StockholdersEquity")
                _, minority = unique("MinorityInterest")
                equity = parent + minority if parent is not None and minority is not None else None
            if equity is None and current is not None and assets is not None:
                equity_line, parent = unique("StockholdersEquity")
                if parent is not None:
                    # Reconcile both sides when the filer omits a standalone
                    # liabilities total and reports only parent equity.
                    segment = order[order.index(current_line) + 1:order.index(equity_line)]
                    terms = [(line, amount) for line, tag, amount in rows
                             if line in segment and (re.search(r"(liabilit|debt).*noncurrent$", tag)
                                                     or tag.endswith(":leaseliabilitynoncurrent"))]
                    if len({line for line, _ in terms}) == len(terms) and assets - parent == current + sum(v for _, v in terms):
                        equity = parent
            if assets is not None and equity is not None:
                liabilities = assets - equity
    cash_line, cash = unique(CASH)
    if cash is None:
        alternate = cash_selections(rows).get(CASH.lower(), set())
        if len(alternate) == 1:
            cash_line, cash = unique(RESTRICTED_CASH)
    if assets is None or assets <= 0 or total != assets or liabilities is None or liabilities < 0:
        return None
    cash_tags = ECON["VERIFIED_DEBT_TAGS"]["shortSecurities"]
    cash_extra, securities = unique(*cash_tags)
    if cash is not None and (cash < 0 or order.index(cash_line) >= order.index(last_asset)):
        return None
    liquid = cash or 0
    if securities is not None and securities > 0 and cash_extra != cash_line and order.index(cash_extra) < order.index(last_asset):
        liquid += securities
    deductions = {}
    for tag in NONDEBT:
        line, value = unique(tag)
        if value is not None and value > 0 and order.index(last_asset) < order.index(line) < order.index(last_balance):
            if line in deductions:
                return None
            deductions[line] = (tag, value)
    exempt = sum(value for _, value in deductions.values())
    on_sheet = {tag for tag, _ in deductions.values()}
    note_leases = {}
    for tag in ("OperatingLeaseLiabilityCurrent", "OperatingLeaseLiabilityNoncurrent"):
        amounts = facts.get(tag.lower(), set())
        if len(amounts) == 1 and tag not in on_sheet:
            amount, = amounts
            if amount > 0:
                note_leases[tag] = amount
    exempt += sum(note_leases.values())
    if exempt > liabilities or liquid > assets:
        return None
    return {"netDebt": liabilities - exempt - liquid, "totalLiabilities": liabilities,
            "liquidAssets": liquid, "excludedLiabilityTags": dict(deductions.values()) | note_leases}


def original_health(raw, filing, annuals, maximum):
    parsed = original_facts(raw, filing["cik"], filing["reportDate"], filing["form"])
    if not parsed or len(annuals) != 3 or any(value <= 0 for value in annuals):
        return {"status": "incomplete-consolidated-statement", "pass": False}
    facts, tables = parsed
    comparison = fmean(annuals[-2:])
    exact = exact_balance(facts, tables[0], filing) if len(tables) == 1 else None
    if exact is not None:
        ratio = exact["netDebt"] / comparison
        status = "reconciled-original-filing-net-debt" if exact["recognizedCash"] else "reported-gross-debt-upper-bound"
        return {"status": status, "pass": ratio <= maximum, "ratio": ratio, "basis": exact}
    if len(tables) == 1 and (bound := upper_bound(tables[0], facts)) is not None:
        ratio = math.nextafter(bound["netDebt"] / comparison, math.inf)
        return {"status": "original-filing-net-debt-upper-bound", "pass": ratio <= maximum, "ratio": ratio, "basis": bound}
    return {"status": "incomplete-verified-debt", "pass": False}


def pinned(path, digest):
    return json.loads(FORM["checked"](path, digest))


def original_source(directory, accession, spec, selected, original):
    assert spec["cik"] == selected["issuerId"] == original["cik"].zfill(10)
    assert spec["period"] == original["period"] and spec["form"] == original["form"] in {"10-Q", "10-K"}
    assert spec["filed"] == original["filed"]
    assert BROAD["sec_month"](date.fromisoformat(spec["reportDate"])) == original["period"]
    target = urlsplit(spec["url"])
    assert (target.scheme, target.netloc) == ("https", "www.sec.gov")
    assert target.path == f"/Archives/edgar/data/{int(spec['cik'])}/{accession.replace('-', '')}/{spec['document']}"
    assert spec["file"] == accession + ".htm"
    return FORM["checked"](directory / spec["file"], spec["sha256"])


def prices(original, cap_rule):
    return {h: {method: forecasts[method] for method in METHODS if method != CAPPED} |
            {CAPPED: CAP_FORECAST(original, forecasts, forecasts[BROAD["GARP"]], cap_rule)}
            for h, forecasts in original["forecasts"].items()}


def recalculate_split_formation(data, day, original_rows, coverage, config):
    prepared = {row["securityId"]: row for row in data["inputRows"][day]}
    if day != coverage["formation"]:
        return prepared, {row["securityId"]: row for row in original_rows}
    for correction in coverage["corrections"]:
        row = prepared[correction["securityId"]]
        assert row["weight"] == correction["originalCapitalization"] and row["formationShareFactor"] == 1
        row["weight"] = row["marketCap"] = correction["correctedCapitalization"]
        row["formationShareFactor"] = correction["splitFactor"]
    return prepared, {row["securityId"]: row for row in BROAD["forecast_cohorts"](data, config)[day]}


def freeze(formations, directory):
    rules = READ(REGISTER)
    acceleration = pinned(RESEARCH / "fair-value-operating-acceleration-registration.json", rules["sampleSha256"])
    coverage = pinned(RESEARCH / "fair-value-formation-coverage-audit.json", rules["coverageSha256"])
    sources = pinned(directory / "sources.json", rules["sourceManifestSha256"])
    cap_rule = pinned(RESEARCH / "fair-value-capped-transfer-registration.json", rules["cappedRulesSha256"])["candidates"][CAPPED]
    health_rules = pinned(ECON["REGISTER"], rules["healthRulesSha256"])
    configs = {name: FORM["READ"](RESEARCH / f"fair-value-broad-{name}-registration.json") for name in acceleration["cohorts"]}
    output, checked_sources = {}, set()
    for name, spec in acceleration["cohorts"].items():
        day, pins = spec["formation"], spec["files"]
        original = pinned(formations / name / "forecast.json", pins["forecast.json"])
        data = pinned(formations / name / "financials.json", pins["financials.json"])
        assert original["formation"] == day and original["inputSha256"] == pins["financials.json"]
        assert original["registrationSha256"] == HASH((RESEARCH / f"fair-value-broad-{name}-registration.json").read_bytes())
        prepared, rebuilt = recalculate_split_formation(data, day, original["rows"], coverage, configs[name])
        roster, details = [], []
        for base in original["rows"]:
            sid = base["securityId"]
            current = rebuilt[sid]
            if not current["eligibleBeforeHealthScreen"] or current["weight"] < rules["minimumCapitalization"]:
                continue
            was_healthy = base["eligible"]
            health = current["health"]["pass"]
            if not health and current["health"]["status"] == "incomplete-verified-debt":
                selected = prepared[sid]
                accession = selected["filing"]["accession"]
                assert selected["filing"]["filed"] <= day
                filing = sources[accession]
                checked_sources.add(accession)
                raw = original_source(directory, accession, filing, selected, data["filings"][accession])
                annuals = [year["operatingIncome"] * 1e6 for year in selected["annuals"]]
                result = original_health(raw, filing | {"accession": accession}, annuals,
                                         health_rules["healthDebtToOperatingIncomeCeiling"])
                health = result["pass"]
                details.append({"issuerId": current["issuerId"], "securityId": sid, "name": base["name"], "accession": accession,
                                "marketCap": current["weight"], "reportDate": filing["reportDate"], "healthEvidence": result})
            row = {k: current[k] for k in ("issuerId", "securityId", "weight", "price")}
            row |= {"name": base["name"], "previouslyHealthy": was_healthy, "healthy": health}
            if health or was_healthy:
                row["forecasts"] = prices(current, cap_rule)
            roster.append(row)
        # Coverage changes come only from the source repair. Rebuilt earnings
        # forecasts use the same old formula with the corrected June share basis.
        assert all(row["healthy"] for row in roster if row["previouslyHealthy"])
        total = sum(row["weight"] for row in roster)
        before = [row for row in roster if row["previouslyHealthy"]]
        after = [row for row in roster if row["healthy"]]
        output[name] = {"formation": day, "rows": roster, "sourceCheck": details, "coverage": {
            "otherwiseEligible": len(roster), "previouslyHealthy": len(before), "healthy": len(after),
            "previousHealthyCapitalShare": sum(row["weight"] for row in before) / total,
            "healthyCapitalShare": sum(row["weight"] for row in after) / total}}
    assert checked_sources == sources.keys()
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": output}


def score(forecast, development):
    rules = READ(REGISTER)
    receipt = READ(RECEIPT)
    book = pinned(forecast, receipt["objects"]["forecasts.json"])
    assert HASH(REGISTER.read_bytes()) == book["registrationSha256"] == receipt["registrationSha256"]
    sample = pinned(RESEARCH / "fair-value-operating-acceleration-registration.json", rules["sampleSha256"])
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    ranking = pinned(RESEARCH / "fair-value-shortlist-ranking-registration.json", sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    style = runpy.run_path(str(SCRIPTS / "valuation-research-broad-adaptive-style.py"))
    pairs = runpy.run_path(str(SCRIPTS / "valuation-research-shortlist-ranking.py"))
    views = {"originalHealth": {}, "recoveredHealth": {}}
    for name, cohort in book["cohorts"].items():
        spec = sample["cohorts"][name].get("development")
        if spec is None:
            continue
        folder = development / name
        outcome = pinned(folder / "outcome.json", spec["files"]["outcome.json"])
        index_source = folder / "sp500.csv"
        FORM["checked"](index_source, spec["files"]["sp500.csv"])
        assert (outcome.get("forecastSha256") or outcome["originalForecastSha256"]) == sample["cohorts"][name]["files"]["forecast.json"]
        day, terminal, horizon = outcome["formation"], outcome["terminal"], outcome["horizon"]
        assert day == cohort["formation"] and horizon == spec["horizon"]
        levels = BROAD["V"]["market_closes"](index_source)
        cases = {row["securityId"]: row for row in outcome["cases"]}
        for view, field in (("originalHealth", "previouslyHealthy"), ("recoveredHealth", "healthy")):
            selected = []
            for row in cohort["rows"]:
                if not row[field]:
                    continue
                case = cases[row["securityId"]]
                actual = case["observedPrice"]
                assert actual is None or abs(case["impliedFormationClose"] / row["price"] - 1) <= 0.015
                selected.append(row | {"name": case["ticker"] or row["securityId"], "forecasts": row["forecasts"][str(horizon)],
                                       "observed": actual, "indexRatio": levels[terminal] / levels[day]})
            views[view].setdefault(horizon, {})[day] = selected
    scores = {view: {horizon: {"priceAndCalls": style["report_methods"](windows, METHODS, rate, discount, horizon),
                              "sameSize": pairs["compare"](windows, METHODS, horizon, rate, discount, ranking)}
                     for horizon, windows in horizons.items()} for view, horizons in views.items()}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "forecastSha256": receipt["objects"]["forecasts.json"],
            "coverage": {name: cohort["coverage"] for name, cohort in book["cohorts"].items()}, "development": scores}


def checked_forward(path, original_rows, reg, freeze_receipt, horizon, terminal, rehearsal_path=None):
    rules = READ(FORWARD_REGISTER)
    receipt = pinned(RECEIPT, rules["recoveryReceiptSha256"])
    expected = rules["cohorts"][reg["formation"]]
    close = datetime.fromisoformat(expected["closeAt"])
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) <= datetime.fromisoformat(rules["registeredAtUtc"]) < close
    assert (expected["terminal"], expected["horizon"], close) == (
        reg["terminal"], reg["scoreHorizon"], datetime.fromisoformat(reg["terminalCloseUtc"]))
    assert freeze_receipt["registrationSha256"] == expected["formationRegistrationSha256"]
    assert freeze_receipt["objects"]["forecast.json"] == expected["originalForecastSha256"]
    if rehearsal_path:
        trial = expected["rehearsal"]
        assert HASH(rehearsal_path.read_bytes()) == trial["registrationSha256"]
        assert (terminal, horizon) == (trial["terminal"], trial["horizon"])
    else:
        assert (terminal, horizon) == (expected["terminal"], expected["horizon"])
    digest = rules["forecastSha256"]
    assert digest == receipt["objects"]["forecasts.json"]
    book = pinned(path, digest)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    cohort = book["cohorts"][expected["cohort"]]
    assert cohort["formation"] == expected["formation"] == reg["formation"]
    coverage = pinned(RESEARCH / "fair-value-formation-coverage-audit.json", rules["capitalizationAuditSha256"])
    changes = {row["securityId"]: row for row in coverage["corrections"]} if coverage["formation"] == reg["formation"] else {}
    originals = {row["securityId"]: row for row in original_rows}
    assert len(originals) == len(original_rows) and changes.keys() <= originals.keys()
    wider = {row["securityId"]: row for row in cohort["rows"]}
    assert len(wider) == len(cohort["rows"])
    weights = {sid: changes[sid]["correctedCapitalization"] if sid in changes else original["weight"]
               for sid, original in originals.items()}
    assert set(wider) == {sid for sid, weight in weights.items() if weight >= rules["cutoffUsd"]}
    methods = rules["methods"]
    assert tuple(methods) == METHODS
    h, views = str(horizon), {"originalHealth": [], "recoveredHealth": []}
    for sid, row in wider.items():
        original = originals[sid]
        assert (row["issuerId"], row["price"], row["weight"]) == (original["issuerId"], original["price"], weights[sid])
        if sid in changes:
            assert original["weight"] == changes[sid]["originalCapitalization"] and original["price"] == changes[sid]["price"]
        assert row["previouslyHealthy"] == original["eligible"]
        if row["healthy"]:
            estimates = row["forecasts"][h]
            assert set(estimates) == set(methods) and all(math.isfinite(p) and p > 0 for p in estimates.values())
            views["recoveredHealth"].append(row)
        if row["previouslyHealthy"]:
            assert row["healthy"]
            views["originalHealth"].append(row)
    assert len(views["originalHealth"]) == expected["originalHealthCompanies"]
    assert len(views["recoveredHealth"]) == expected["recoveredHealthCompanies"]
    inputs = {"registrationSha256": HASH(FORWARD_REGISTER.read_bytes()), "forecastSha256": digest,
              "capitalizationCutUsd": rules["cutoffUsd"], "coverage": cohort["coverage"]}
    return rules, views, inputs


def ranking_formation(checked, horizon, formation, terminal, prices=None, ratio=None):
    _, views, proof = checked
    rows, key = [], str(horizon)
    for row in views["recoveredHealth"]:
        sid, price = row["securityId"], row["price"]
        terminal_price = None
        if prices is not None:
            outcome = prices[sid]
            assert outcome["formationClose"] == price
            terminal_price = outcome["observed"][key]
        rows.append({"id": sid, "issuerId": row["issuerId"], "weight": row["weight"],
                     "actual": None if terminal_price is None else terminal_price / price,
                     "forecasts": {method: target / price for method, target in row["forecasts"][key].items()}})
    return {"formation": formation, "terminal": terminal, "indexRatio": ratio, "rows": rows,
            "rosterRegistrationSha256": proof["registrationSha256"], "healthForecastSha256": proof["forecastSha256"]}


def forward_readout(checked, prices, market_ratio, reg, horizon, symbols, compare, *, include_gain_capture=False):
    rules, views, inputs = checked
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", rules["comparisonRulesSha256"])
    ranking = pinned(RESEARCH / "fair-value-shortlist-ranking-registration.json", rules["rankingRulesSha256"])
    picks = runpy.run_path(str(SCRIPTS / "valuation-research-shortlist-ranking.py"))["compare"]
    gain_capture = (runpy.run_path(str(SCRIPTS / "valuation-research-capital-upside-shortlist.py"))["forward_gain_readout"]
                    if include_gain_capture else None)
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    h, cap, methods = str(horizon), rules["cutoffUsd"], rules["methods"]
    comparison = reg | {"scoreHorizon": horizon, "comparisons": reg["comparisons"] | {"marketCapCuts": [cap]}}
    sources = {"originalForecast": rules["cohorts"][reg["formation"]]["originalForecastSha256"],
               "recoveredBalanceForecast": inputs["forecastSha256"]}
    reports = {}
    for name, view in views.items():
        rows, quotes, shortlist = [], {}, []
        for row in view:
            sid = row["securityId"]
            outcome = prices[sid]
            assert row["price"] == outcome["formationClose"]
            # The source price stays in the original class and formation share
            # units. Use the separately verified capitalization only for weights.
            quotes[sid] = outcome | {"marketCap": row["weight"]}
            ticker = symbols.get(sid, sid)
            rows.append(row | {"ticker": ticker})
            shortlist.append(row | {"name": ticker, "forecasts": row["forecasts"][h],
                                    "observed": outcome["observed"][h], "indexRatio": market_ratio})
        report = compare(sources, rows, methods, quotes, market_ratio, comparison, weight_company_calls=True,
                         compare_threshold_calls=include_gain_capture)
        report["equalSizeShortlist"] = picks({reg["formation"]: shortlist}, methods, horizon, rate, discount, ranking,
                                            include_issuer_picks=include_gain_capture, include_size_bounds=include_gain_capture)
        if gain_capture:
            report["majorOutperformanceGainCapture"] = gain_capture(shortlist, report["equalSizeShortlist"], discount, reg)
        reports[name] = report
    return inputs | {"views": reports}


def forward_preflight(formations, forecast):
    rules = READ(FORWARD_REGISTER)
    cohorts = {}
    for expected in rules["cohorts"].values():
        name = expected["cohort"]
        registration = RESEARCH / f"fair-value-broad-{name}-registration.json"
        reg = pinned(registration, expected["formationRegistrationSha256"])
        freeze_receipt = READ(RESEARCH / f"fair-value-broad-{name}-freeze.json")
        book = pinned(formations / name / "forecast.json", expected["originalForecastSha256"])
        assert book["registrationSha256"] == freeze_receipt["registrationSha256"] and book["formation"] == reg["formation"]
        rows = [row for row in book["rows"] if row["eligibleBeforeHealthScreen"] and row["weight"] >= reg["minimumMarketCap"]]
        _, _, summary = checked_forward(forecast, rows, reg, freeze_receipt, reg["scoreHorizon"], reg["terminal"])
        cohorts[name] = {"formation": reg["formation"], "terminal": reg["terminal"], "horizon": reg["scoreHorizon"],
                         "closeAt": reg["terminalCloseUtc"], **summary["coverage"]}
    return {"registrationSha256": HASH(FORWARD_REGISTER.read_bytes()), "forecastSha256": rules["forecastSha256"],
            "capitalizationCutUsd": rules["cutoffUsd"], "cohorts": cohorts}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    prepare = modes.add_parser("freeze")
    prepare.add_argument("formations", type=Path)
    prepare.add_argument("sources", type=Path)
    scoring = modes.add_parser("score")
    scoring.add_argument("forecast", type=Path)
    scoring.add_argument("development", type=Path)
    preflight = modes.add_parser("forward-preflight")
    preflight.add_argument("formations", type=Path)
    preflight.add_argument("forecast", type=Path)
    args = parser.parse_args()
    if args.mode == "freeze":
        result = freeze(args.formations, args.sources)
    elif args.mode == "score":
        result = score(args.forecast, args.development)
    else:
        result = forward_preflight(args.formations, args.forecast)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
