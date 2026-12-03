"""Apply the frozen operating challengers to the dated company valuation book."""

import math
from pathlib import Path
import runpy
from statistics import median

HERE = Path(__file__).resolve().parent
MARGIN = runpy.run_path(str(HERE / "valuation-research-incremental-margin.py"))
MARGIN_TRIAL = MARGIN["MARGIN_TRIAL"]
GROWTH = MARGIN_TRIAL["BASE"]
CAPPED, GARP = GROWTH["CAPPED"], GROWTH["GARP"]
GROWTH_CANDIDATE, MARGIN_CANDIDATE = GROWTH["CANDIDATE"], MARGIN["CANDIDATE"]
METHODS = (CAPPED, GROWTH_CANDIDATE, MARGIN_CANDIDATE)


def book_inputs(book, day, growth_rules, margin_rules):
    reference = [row for row in book["rows"] if row["observedOperatingLogGrowth"] is not None]
    sales, margins = {}, {}
    for row in reference:
        sid = row["securityId"]
        annual = row["annualRecords"][:3]
        if (sales_evidence := GROWTH["sales_spread_from_history"](annual, day)) is not None:
            sales[sid] = sales_evidence
        periods = MARGIN_TRIAL["comparable_history_periods"](annual, day)
        if (margin_evidence := MARGIN["evidence_from_periods"](periods, margin_rules)) is not None:
            observed = {"opGrowth": row["observedOperatingLogGrowth"]}
            correction = MARGIN_TRIAL["corrections"](row, observed, margin_evidence, MARGIN_CANDIDATE,
                                                      MARGIN["projected_margin_change"])
            if correction is not None:
                margins[sid] = margin_evidence | {"marginCorrection": correction[MARGIN_CANDIDATE]}
    median_correction = (median(value["marginCorrection"] for value in margins.values())
                         if len(margins) >= margin_rules["minimumMatchedPeers"] else None)
    return {"sales": sales, "margins": margins, "marginPeerCorrection": median_correction,
            "enoughSalesPeers": len(sales) >= growth_rules["minimumComparablePeers"]}


def company_sensitivity(company, row, book, inputs, economics, cap_rule, rate, discount):
    sid = row["securityId"]
    assert company["formationPrice"] == row["price"] and company["filing"]["accession"] == row["filing"]["accession"]
    assert company["marketCapitalizationProxy"] == row["weight"]
    sales_evidence, margin_evidence = inputs["sales"].get(sid), inputs["margins"].get(sid)
    limit, duration = GROWTH["DURABLE"]["limit"], GROWTH["DURABLE"]["decay_sum"]
    cap = economics["maxRelativeOperatingLogGrowth"]
    spread, adjustment = 0.0, 0.0
    relative = None
    if row["observedOperatingLogGrowth"] is not None:
        relative = row["observedOperatingLogGrowth"] - book["medianOperatingLogGrowth"]
        if sales_evidence is not None and inputs["enoughSalesPeers"]:
            spread = min(sales_evidence["halfSpread"], cap - abs(limit(relative, cap)))
        if margin_evidence is not None and inputs["marginPeerCorrection"] is not None:
            adjustment = MARGIN_TRIAL["relative_adjustment"](relative, margin_evidence["marginCorrection"],
                                                              inputs["marginPeerCorrection"], cap)

    prices = {}
    for years in economics["horizons"]:
        h = str(years)
        source = row["forecasts"][h]
        assert all(company["horizons"][h]["forecasts"][m]["horizonPrice"] == source[m] for m in (GARP, "upsideProtected"))
        if relative is None or source[GARP] is None:
            prices[h] = dict.fromkeys(METHODS)
            continue
        fade = duration(economics["operatingGrowthHalfLifeYears"], years)
        expected_garp = (row["price"] * (1 + economics["marketPriceGrowth"]) ** years * math.exp(limit(relative, cap) * fade)
                         * (book["medianMultiple"] / row["currentMultiple"]) ** economics["medianMultipleLogWeight"])
        assert math.isclose(expected_garp, source[GARP], rel_tol=1e-11), (row["ticker"], years)
        baseline = GROWTH["ENTERPRISE"]["capped"](row, source, source[GARP], cap_rule)
        point = source | {CAPPED: baseline}
        targets = {CAPPED: baseline, GROWTH_CANDIDATE: GROWTH["scenario_price"](row, point, spread, fade, cap_rule),
                   MARGIN_CANDIDATE: MARGIN_TRIAL["adjusted_price"](row, point, adjustment, fade, cap_rule)}
        prices[h] = {name: {"horizonPrice": target, "entryCeiling": target * (1 - discount) / (1 + rate) ** years}
                     for name, target in targets.items()}
    return {"ticker": row["ticker"], "securityId": sid, "formationPrice": row["price"], "marketCapUsd": row["weight"],
            "sourceTier": company.get("sourceTier", "periodic"), "salesScenarioEvidence": sales_evidence,
            "incrementalMarginEvidence": margin_evidence, "salesScenarioHalfSpread": spread,
            "relativeLogGrowthAdjustment": adjustment, "horizons": prices}


def summarize(companies, horizon):
    entries = [(row, row["horizons"][str(horizon)]) for row in companies]
    comparable = [(row, values) for row, values in entries if values[CAPPED] is not None]
    baseline = [row["ticker"] for row, values in comparable if row["formationPrice"] <= values[CAPPED]["entryCeiling"]]
    changes = {}
    for method in (GROWTH_CANDIDATE, MARGIN_CANDIDATE):
        calls = [row["ticker"] for row, values in comparable if row["formationPrice"] <= values[method]["entryCeiling"]]
        changes[method] = {"calls": calls, "added": [ticker for ticker in calls if ticker not in baseline],
                           "removed": [ticker for ticker in baseline if ticker not in calls],
                           "changedPrices": sum(values[method]["horizonPrice"] != values[CAPPED]["horizonPrice"]
                                                for _, values in comparable)}
    return {"healthyGrowers": len(entries), "comparablePrices": len(comparable), "cappedBlendCalls": baseline,
            "challengers": changes}


def compare(snapshot, snapshot_digest, base, expanded):
    growth_rules, growth_inputs = GROWTH["plan"]()
    margin_rules, margin_inputs = MARGIN_TRIAL["plan"](MARGIN["REGISTER"])
    economics_file = "fair-value-business-economics-registration.json"
    caps_file = "fair-value-capped-transfer-registration.json"
    assert all(growth_inputs[name] == margin_inputs[name] for name in (economics_file, caps_file))
    economics = growth_inputs[economics_file]
    cap_rule = growth_inputs[caps_file]["candidates"][CAPPED]
    day = snapshot["formation"]
    base_inputs, expanded_inputs = (book_inputs(book, day, growth_rules, margin_rules) for book in (base, expanded))
    base_rows, expanded_rows = ({row["securityId"]: row for row in book["rows"]} for book in (base, expanded))
    companies = []
    for company in snapshot["companies"]:
        if not company["healthyGrowth"]:
            continue
        sid = company["securityId"]
        provisional = company.get("sourceTier") == "provisional-earnings-release"
        book, inputs, row = ((expanded, expanded_inputs, expanded_rows[sid]) if provisional else
                            (base, base_inputs, base_rows[sid]))
        companies.append(company_sensitivity(company, row, book, inputs, economics, cap_rule,
                                              snapshot["benchmarkRates"][0], snapshot["discount"]))
    companies.sort(key=lambda row: (-row["marketCapUsd"], row["securityId"]))
    summary = {str(cap): {str(year): summarize([row for row in companies if row["marketCapUsd"] >= cap], year)
                         for year in economics["horizons"]} for cap in (50_000_000_000, 100_000_000_000)}
    digest = GROWTH["HASH"]
    return {"role": "Dated shortlist sensitivity to the frozen operating challengers", "formation": day,
            "snapshotSha256": snapshot_digest, "referenceRate": snapshot["benchmarkRates"][0],
            "discount": snapshot["discount"], "growthScenarioRegistrationSha256": digest(GROWTH["REGISTER"].read_bytes()),
            "incrementalMarginRegistrationSha256": digest(MARGIN["REGISTER"].read_bytes()),
            "regularPeerEvidence": {"salesScenarios": len(base_inputs["sales"]), "incrementalMargins": len(base_inputs["margins"])},
            "provisionalPeerEvidence": {"salesScenarios": len(expanded_inputs["sales"]), "incrementalMargins": len(expanded_inputs["margins"])},
            "summary": summary, "companies": companies}
