"""Compare equity and net-debt-adjusted multiples with the same operating forecast."""

import argparse
from datetime import date
import json
import math
from pathlib import Path
import runpy
from statistics import median

HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
DURABLE = runpy.run_path(str(HERE / "valuation-research-durable-earnings.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
READ, HASH, RESEARCH = (STYLE[key] for key in ("READ", "HASH", "RESEARCH"))
ECON = STYLE["ECONOMICS"]
REGISTER = RESEARCH / "fair-value-enterprise-multiple-registration.json"
RECEIPT = RESEARCH / "fair-value-enterprise-multiple-receipt.json"
ANNUAL_REGISTER = RESEARCH / "fair-value-enterprise-multiple-annual-registration.json"
ANNUAL_RECEIPT = RESEARCH / "fair-value-enterprise-multiple-annual-receipt.json"
CAPPED, GARP, EQUITY, ENTERPRISE = "equalBlendCappedAt40Pct", "growthAtReasonablePrice", "equityPeer", "enterprisePeer"
EQUITY_BLEND, ENTERPRISE_BLEND = "equityPeerCapped", "enterprisePeerCapped"
METHODS = (CAPPED, GARP, "fixed10", EQUITY, ENTERPRISE, EQUITY_BLEND, ENTERPRISE_BLEND)


def pinned(path, digest):
    data = path.read_bytes()
    assert HASH(data) == digest, path
    return data


def registered_rules(registration):
    rules = READ(registration)
    if registration == ANNUAL_REGISTER:
        primary = json.loads(pinned(REGISTER, rules["primaryRegistrationSha256"]))
        return primary | rules
    return rules


def registered_sample(rules):
    return json.loads(pinned(RESEARCH / "fair-value-operating-acceleration-registration.json", rules["sampleRegistrationSha256"]))


def source_facts(root, rules, *, extra_tags=()):
    # The enterprise, historical-multiple, and profitability trials only consume these statement facts.
    tags = {tag for terms in (ECON["FLOW"], ECON["VERIFIED_DEBT_TAGS"]) for alternatives in terms.values()
            for tag in alternatives}
    tags.update(("WeightedAverageNumberOfDilutedSharesOutstanding", "StockholdersEquityNoteStockSplitConversionRatio1"))
    tags.update(extra_tags)
    pinned_facts = {}
    for name, source in rules["sourceRules"].items():
        rules_file = RESEARCH / f"fair-value-{source['registration']}.json"
        files = json.loads(pinned(rules_file, source["sha256"]))[source["filesKey"]]
        folder = root / name
        if name == "december-2021":
            local = {file: digest for file, digest in files.items() if (folder / file).is_file()}
            base = STYLE["read_facts"](root / "base", {file: files[file] for file in files.keys() - local.keys()}, tags=tags)
            pinned_facts[name] = base | STYLE["read_facts"](folder, local, tags=tags)
        else:
            pinned_facts[name] = STYLE["read_facts"](folder, files, tags=tags)
    return pinned_facts


def net_debt_per_share(row, source, facts, formation, max_annual_age):
    filing = source["filing"]
    assert row["issuerId"] == source["issuerId"] and row["basis"]["accession"] == filing["accession"]
    assert row["price"] > 0 and row["weight"] > 0
    annuals = [] if not max_annual_age else sorted(
        (annual for annual in source["years"] if annual["form"] == "10-K" and annual["filed"] < formation
         and annual["periodEnd"] < filing["periodEnd"]
         and (date.fromisoformat(formation) - date.fromisoformat(annual["periodEnd"])).days <= max_annual_age),
        key=lambda annual: annual["periodEnd"], reverse=True)
    for record in [filing, *annuals]:
        balance = ECON["verified_balance"](facts, {**record, "end": record["periodEnd"]})
        if balance is None:
            continue
        net_debt = balance["netDebt"] / (row["weight"] / row["price"])
        if net_debt + row["price"] > 0:
            return net_debt, record
    return None, None


def capped(row, point, growth, rule):
    lead = point["upsideProtected"]
    cap = row["price"] * rule["adjustmentCapAsShareOfFormationPrice"]
    return lead + max(-cap, min(cap, rule["growthWeight"] * (growth - lead)))


def multiples(base, price, net_debt, equity_median, enterprise_median, convergence):
    equity_now = base["multiple"]
    enterprise_now = (price + net_debt) / base["eps"]
    equity = equity_now * (equity_median / equity_now) ** convergence
    enterprise = enterprise_now * (enterprise_median / enterprise_now) ** convergence
    return equity, enterprise


def freeze(formation_root, facts_root, registration):
    rules = registered_rules(registration)
    economics = json.loads(pinned(ECON["REGISTER"], rules["forecastRulesSha256"]))
    cap_rule = json.loads(pinned(RESEARCH / "fair-value-capped-transfer-registration.json", rules["cappedRulesSha256"]))["candidates"][CAPPED]
    convergence = economics["medianMultipleLogWeight"]
    facts = source_facts(facts_root, rules)
    cohorts = {}
    for name, spec in registered_sample(rules)["cohorts"].items():
        files, day = spec["files"], spec["formation"]
        original = json.loads(pinned(formation_root / name / "forecast.json", files["forecast.json"]))
        financials = json.loads(pinned(formation_root / name / "financials.json", files["financials.json"]))
        assert (original["formation"], original["inputSha256"]) == (day, files["financials.json"])
        source = {row["securityId"]: row for row in financials["inputRows"][day]}
        forecastable = {row["securityId"]: row for row in original["rows"] if row.get("forecasts")}
        bases = {sid: basis for sid, row in forecastable.items() if (basis := DURABLE["operating_basis"](row)) is not None}
        assert all(sid in bases for sid, row in forecastable.items() if row["eligible"])
        source_facts_for_day = facts.get(name, facts["base"])
        max_annual_age = rules.get("maximumAnnualBalanceAgeDays")
        balances = {sid: net_debt_per_share(forecastable[sid], source[sid], source_facts_for_day.get(source[sid]["issuerId"], {}),
                                             day, max_annual_age) for sid in bases}
        qualified = {sid: debt for sid, (debt, _) in balances.items() if debt is not None}
        original_median = median(base["multiple"] for base in bases.values())
        growth_median = median(base["opGrowth"] for base in bases.values())
        equity_median = median(bases[sid]["multiple"] for sid in qualified)
        enterprise_median = median((forecastable[sid]["price"] + debt) / bases[sid]["eps"] for sid, debt in qualified.items())
        rows = {}
        for sid, row in forecastable.items():
            if not row["eligible"]:
                continue
            base = bases[sid]
            debt, balance_source = balances[sid]
            original_exit = base["multiple"] * (original_median / base["multiple"]) ** convergence
            growth = DURABLE["limit"](base["opGrowth"] - growth_median, economics["maxRelativeOperatingLogGrowth"])
            exits = None if debt is None else multiples(base, row["price"], debt, equity_median, enterprise_median, convergence)
            forecasts = {}
            for horizon, point in row["forecasts"].items():
                baseline = capped(row, point, point[GARP], cap_rule)
                assert abs(baseline - point.get(CAPPED, baseline)) <= 1e-9 * max(1, baseline)
                decay = DURABLE["decay_sum"](economics["operatingGrowthHalfLifeYears"], int(horizon))
                earnings = base["eps"] * (1 + economics["marketPriceGrowth"]) ** int(horizon) * math.exp(growth * decay)
                assert math.isclose(earnings * original_exit, point[GARP], rel_tol=1e-11), (day, sid, horizon)
                equity = point[GARP] if exits is None else earnings * exits[0]
                enterprise = point[GARP] if exits is None else max(0.0, earnings * exits[1] - debt)
                forecasts[horizon] = {CAPPED: baseline, GARP: point[GARP], "fixed10": point["fixed10"],
                                      EQUITY: equity, ENTERPRISE: enterprise,
                                      EQUITY_BLEND: capped(row, point, equity, cap_rule),
                                      ENTERPRISE_BLEND: capped(row, point, enterprise, cap_rule)}
            rows[sid] = {key: row[key] for key in ("issuerId", "price", "weight")} | {
                "netDebtPerShare": debt, "forecasts": forecasts}
            if max_annual_age and balance_source:
                rows[sid]["balanceSource"] = {"accession": balance_source["accession"], "periodEnd": balance_source["periodEnd"],
                                              "annualFallback": balance_source != source[sid]["filing"]}
        cohorts[name] = {"formation": day, "originalForecastSha256": files["forecast.json"], "qualifiedPeers": len(qualified),
                         "originalEquityMedian": original_median, "matchedEquityMedian": equity_median,
                         "matchedEnterpriseMedian": enterprise_median, "rows": rows}
    return {"registrationSha256": HASH(registration.read_bytes()), "cohorts": cohorts}


def score(forecast, development, registration, receipt_path):
    rules, receipt = registered_rules(registration), READ(receipt_path)
    raw = pinned(forecast, receipt["objects"]["forecasts.json"])
    book = json.loads(raw)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(registration.read_bytes())
    decision = STYLE["ECONOMICS"]["CALLS"]["REGISTRATION"]
    calls = json.loads(pinned(decision, rules["decisionRulesSha256"]))
    ranking = json.loads(pinned(RANKING["REGISTER"], rules["shortlistRulesSha256"]))
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    valuations, coverage = {}, {}
    for cohort, spec in registered_sample(rules)["cohorts"].items():
        if "development" not in spec:
            continue
        pin = spec["development"]
        outcome = json.loads(pinned(development / cohort / "outcome.json", pin["files"]["outcome.json"]))
        index = development / cohort / "sp500.csv"
        pinned(index, pin["files"]["sp500.csv"])
        levels = STYLE["RANGES"]["BROAD"]["V"]["market_closes"](index)
        day, terminal, horizon = outcome["formation"], outcome["terminal"], outcome["horizon"]
        original = book["cohorts"][cohort]
        assert (day, horizon) == (spec["formation"], pin["horizon"])
        assert (outcome.get("forecastSha256") or outcome["originalForecastSha256"]) == original["originalForecastSha256"]
        closes = {row["securityId"]: row for row in outcome["cases"] if row["healthy"]}
        assert closes.keys() == original["rows"].keys()
        rows = [row | {"forecasts": row["forecasts"][str(horizon)], "observed": closes[sid]["observedPrice"],
                       "name": closes[sid]["ticker"] or sid, "indexRatio": levels[terminal] / levels[day]}
                for sid, row in original["rows"].items() if row["weight"] >= rules["capitalizationUsd"]]
        common = [row for row in rows if row["netDebtPerShare"] is not None]
        valuations.setdefault(horizon, {})[day] = rows
        coverage[day] = {"eligible": len(rows), "withNetDebt": len(common),
                         "withNetDebtCapitalShare": sum(row["weight"] for row in common) / sum(row["weight"] for row in rows)}
        if "maximumAnnualBalanceAgeDays" in rules:
            coverage[day]["annualFallbacks"] = sum(row["balanceSource"]["annualFallback"] for row in common)
    comparisons = {}
    for horizon, rows in valuations.items():
        matched_balances = {day: [row for row in group if row["netDebtPerShare"] is not None] for day, group in rows.items()}
        comparisons[horizon] = {"fullRoster": STYLE["report_methods"](rows, METHODS, rate, discount, horizon),
                                "matchedNetDebt": STYLE["report_methods"](matched_balances, METHODS, rate, discount, horizon),
                                "sameSize": RANKING["compare"](rows, METHODS, horizon, rate, discount, ranking)}
    advance = all(all(result["fullRoster"]["error"][ENTERPRISE_BLEND][metric] < result["fullRoster"]["error"][control][metric]
                      for metric in ("maePp", "rmsePp") for control in (CAPPED, EQUITY_BLEND))
                  and result["sameSize"]["methods"][ENTERPRISE_BLEND]["hits"] >= result["sameSize"]["methods"][CAPPED]["hits"]
                  for result in comparisons.values())
    return {"registrationSha256": book["registrationSha256"], "forecastSha256": HASH(raw), "coverage": coverage,
            "development": comparisons, "advanceCandidate": advance}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("freeze")
    prepare.add_argument("formations", type=Path)
    prepare.add_argument("facts", type=Path)
    evaluate = commands.add_parser("score")
    evaluate.add_argument("forecasts", type=Path)
    evaluate.add_argument("development", type=Path)
    for command in (prepare, evaluate):
        command.add_argument("--annual-fallback", action="store_true")
    args = parser.parse_args()
    registration = ANNUAL_REGISTER if args.annual_fallback else REGISTER
    receipt = ANNUAL_RECEIPT if args.annual_fallback else RECEIPT
    result = (freeze(args.formations, args.facts, registration) if args.command == "freeze" else
              score(args.forecasts, args.development, registration, receipt))
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
