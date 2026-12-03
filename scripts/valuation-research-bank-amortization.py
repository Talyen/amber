"""Reconcile pretax and after-tax non-servicing amortization on the frozen bank pairs."""

import argparse
from collections import Counter, defaultdict
from functools import lru_cache
import importlib.util
import json
from pathlib import Path


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("tangible_bridge", HERE.with_name("valuation-research-bank-tangible.py"))
BANK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BANK)
SOURCE = BANK.SOURCE
PARSER = BANK.load_script("read-valuation-bank-amortization")
AMORTIZATION = "AmortizationOfIntangibleAssets"
SERVICING = ("AmortizationOfMortgageServicingRightsMSRs", "ServicingAssetAtAmortizedValueAmortization1")


def scaled(row, field, multiplier):
    value = row[field] * multiplier
    if value != value.to_integral_value():
        return None
    return int(value)


def scale_options(row):
    return [row["scale"]] if row["scale"] else [1, 1_000, 1_000_000]


def component(sources, aggregate, servicing, parent_earnings, common_earnings):
    pretax, net_tables = [], []
    if len(aggregate) > 1:
        return {"status": "conflicting-filed-amortization-tag"}
    for document, note, servicing_discussed, candidates in sources:
        for row in candidates["subtotal"]:
            for multiplier in scale_options(row):
                value = scaled(row, "value", multiplier)
                if value is not None and (value in aggregate or row["scale"] and not aggregate):
                    pretax.append({"amount": value, "source": document, "basis": "dated-amortization-class-subtotal",
                                   "table": row["table"], "column": row["column"], "label": row["label"],
                                   "printedClasses": row["classes"], "scale": multiplier})
        if len(aggregate) == 1:
            value = min(aggregate)
            if note:
                pretax.append({"amount": int(value), "source": document, **note})
            elif not servicing_discussed and not servicing:
                for row in candidates["gross"]:
                    for multiplier in scale_options(row):
                        if scaled(row, "value", multiplier) == value:
                            pretax.append({"amount": int(value), "source": document, "basis": "filed-expense-with-no-servicing-disclosed",
                                           "table": row["table"], "column": row["column"], "label": row["label"],
                                           "printed": row["printed"], "scale": multiplier})
        net_tables.extend((document, row) for row in candidates["net"])
    if len({x["amount"] for x in pretax}) != 1:
        return {"status": "unresolved-pretax-expense-scope", "taggedAggregate": list(map(int, aggregate))}
    gross = pretax[0]["amount"]
    if gross < 0:
        return {"status": "negative-filed-amortization"}
    net_matches = []
    anchors = set(parent_earnings)
    if common_earnings is not None:
        anchors.add(common_earnings)
    for document, row in net_tables:
        if not any(proof["source"] == document for proof in pretax):
            continue
        for multiplier in scale_options(row):
            net = scaled(row, "net", multiplier)
            opening = scaled(row, "opening", multiplier)
            close = scaled(row, "closing", multiplier)
            if (net is None or close is None or not 0 <= net <= gross or opening not in anchors or
                    row["yearOnlyHeader"] and (opening not in parent_earnings or gross not in aggregate) or
                    row["taxOffset"] is not None and scaled(row, "value", multiplier) != gross):
                continue
            net_matches.append({"afterTax": net, "taxEffectImpliedByGrossAndNet": gross - net, "openingIncome": opening,
                                "closingIncome": close, "source": document, "table": row["table"], "column": row["column"],
                                "filedAdjustmentLabel": row["label"], "openingLabel": row["openingLabel"],
                                "closingLabel": row["closingLabel"], "scale": multiplier})
    applicable_to_common = [row for row in net_matches if row["openingIncome"] == common_earnings]
    selected = applicable_to_common or net_matches
    if len({x["afterTax"] for x in net_matches}) > 1:
        selected = []
    return {"status": "reconciled" if selected else "pretax-only",
            "pretax": gross, "pretaxProof": pretax[0], "filedNetProof": selected[0] if selected else None,
            "commonBasisMatched": bool(selected and applicable_to_common)}


def trailing(quarters, parts, measure, *, nonnegative=True):
    expected = ["current"] if quarters == 4 else ["current", "comparative", "annual"]
    values = {part: measure(parts.get(part, {})) for part in expected}
    if any(amount is None for amount in values.values()):
        return None
    result = values["current"] if quarters == 4 else values["annual"] + values["current"] - values["comparative"]
    return result if not nonnegative or result >= 0 else None


def index(rows, field):
    return {(cohort["decisionAt"], *SOURCE.key(row)): row for cohort in rows for row in cohort[field]}


def run(args):
    dependencies = {}

    def load(name):
        value, dependencies[name] = SOURCE.receipt(name)
        return value, json.loads(SOURCE.archived(value["detail"]))

    baseline, tangible = load("bank-tangible-receipt")
    original, formation = load("bank-fundamentals-freeze")
    observed, outcomes = load("bank-fundamentals-observed")
    shares, capital = load("bank-share-bridge-receipt")
    earnings, supplemented = load("bank-earnings-bridge-receipt")
    prior_formation, proven_formation = load("bank-earnings-notes-freeze")
    prior_target, proven_target = load("bank-earnings-notes-observed")
    for name, checksum in baseline["dependencySha256"].items():
        if dependencies[name] != checksum:
            raise ValueError(f"Frozen input differs from tangible basis: {name}")
    if observed["freezeSha256"] != dependencies["bank-fundamentals-freeze"]:
        raise ValueError("Observed findings do not refer to the frozen bank inputs")
    fixed_filings = BANK.load_sources(args, (prior_formation["originalDocuments"], prior_target["originalDocuments"],
                                            json.loads(SOURCE.archived(earnings["documents"])),
                                            json.loads(SOURCE.archived(baseline["documents"]))))
    frozen = {"formation": index(formation, "rows"), "target": index((x for x in outcomes if x["horizon"] == 5), "cases")}
    old = {"formation": index(proven_formation, "additions"), "target": index(proven_target, "additions")}
    revised = index(supplemented, "cases")
    prior = {(cohort["decisionAt"], *SOURCE.key(case["formation"])): case
             for cohort in capital for case in cohort["cases"]}
    requests = defaultdict(set)
    filing_catalog = {}
    candidates = []

    for cohort in tangible:
        for case in cohort["cases"]:
            if not all(case[side]["status"] == "reconciled" for side in frozen):
                continue
            row_key = cohort["decisionAt"], *SOURCE.key(case)
            windows = {}
            for side, original_rows in frozen.items():
                row = original_rows[row_key]
                windows[side] = SOURCE.window(row, "filing" if side == "formation" else side)
                for _, filing, _, end, quarters, _ in windows[side]:
                    if not SOURCE.safe_source(row["cik"], filing) or not SOURCE.eligible(filing, cohort["decisionAt"], side):
                        raise ValueError(f"Out-of-window original accession: {filing['accession']}")
                    access = filing["accession"]
                    identity = row["cik"], filing["source"], filing["periodEnd"] if filing["form"] == "10-K" else None
                    if filing_catalog.setdefault(access, identity) != identity:
                        raise ValueError(f"Conflicting original accession: {access}")
                    requests[access].add((end, quarters))
            candidates.append((cohort["decisionAt"], case, windows))

    files, statements = {}, {}
    for access, periods in sorted(requests.items()):
        cik, url, annual_end = filing_catalog[access]
        pinned = fixed_filings.get(access)
        if pinned:
            if pinned["cik"] != cik or pinned["source"] != url:
                raise ValueError(f"Archived source disagrees for {access}")
            docs = [dict(pinned, source=url)]
            if exhibit := pinned.get("incorporatedExhibit"):
                docs.append(exhibit)
        else:
            path = args.html_dir / (access + ".html.gz")
            if not path.exists():
                continue
            raw, digest = SOURCE.stage_html(path)
            docs = [{"source": url, "compressedSha256": digest, "originalSha256": SOURCE.digest(raw)}]
        traces = [dict((field, entry[field]) for field in ("source", "originalSha256", "compressedSha256")) for entry in docs]
        files[access] = {**traces[0], "cik": cik}
        if len(traces) > 1:
            files[access]["incorporatedExhibit"] = traces[1]
        for doc in traces:
            raw = SOURCE.archived(doc["compressedSha256"])
            if SOURCE.digest(raw) != doc["originalSha256"]:
                raise ValueError(f"Raw document checksum differs for {access}")
            note, discusses_servicing, parsed = PARSER.inspect(SOURCE, raw, sorted(periods), annual_end=annual_end)
            for period, evidence in parsed.items():
                statements.setdefault((access, *period), []).append((doc["source"], note, discusses_servicing, evidence))

    @lru_cache(maxsize=12)
    def issuer(cik):
        ref = original["sources"][cik]["facts.json.gz"]
        facts = json.loads(SOURCE.archived(ref))
        if int(cik) != int(facts["cik"]):
            raise ValueError(f"Company Facts issuer mismatch for {cik}")
        return ref, facts["facts"]["us-gaap"]

    rows = defaultdict(list)
    for decision, case, windows in candidates:
        row_key = decision, *SOURCE.key(case)
        facts_ref, facts = issuer(case["cik"])
        result = {"cik": case["cik"], "ticker": case["ticker"], "key": case["key"],
                  "bothBankLinksAndEarnings": case["bothBankLinksAndEarnings"], "companyFactsSha256": facts_ref}
        for side, periods in windows.items():
            previous = old[side].get(row_key, {})
            overrides = revised.get(row_key, {}).get("additions", {}).get(side, {}).get("components", {})
            recovered = {(p["accession"], p["start"], p["end"]): p["value"] for p in previous.get("recovered", [])}
            policy_parts = {}
            for name, filing, start, end, quarters, known in periods:
                access = filing["accession"]
                base_income = known["value"] if known else overrides.get(name, recovered.get((access, start, end)))
                def tagged(tag):
                    return SOURCE.fact_values(facts, tag, "USD", access, start, end)
                stats = component(statements.get((access, end, quarters), []), tagged(AMORTIZATION),
                                  set().union(*(tagged(tag) for tag in SERVICING)), tagged("NetIncomeLoss"), base_income)
                policy_parts[name] = {"filing": filing, "start": start, "end": end, "quarters": quarters,
                                      "commonEarnings": base_income, **stats}

            quarter_count = periods[0][4] if periods else None
            pretax = trailing(quarter_count, policy_parts, lambda part: part.get("pretax"))
            after_tax = trailing(quarter_count, policy_parts, lambda part: (part.get("filedNetProof") or {}).get("afterTax"))
            common_tax = trailing(quarter_count, policy_parts, lambda part: (part.get("filedNetProof") or {}).get("afterTax")
                                  if part.get("commonBasisMatched") else None)
            old_income = revised.get(row_key, {}).get("earnings", {}).get(side, prior[row_key][side]["earnings"])
            period_income = trailing(quarter_count, policy_parts, lambda part: part.get("commonEarnings"), nonnegative=False)
            if old_income is not None and period_income is not None and old_income != period_income:
                raise ValueError(f"Filed common earnings do not close to the frozen trailing total: {row_key}, {side}")
            if pretax is None or after_tax is None or after_tax > pretax:
                after_tax = common_tax = None
            result[side] = {"periodComponents": policy_parts, "trailingPretaxAmortization": pretax,
                            "trailingFiledAfterTaxAmortization": after_tax, "trailingCommonEarnings": old_income,
                            "commonIncomeAfterAmortizationAddback": old_income + common_tax
                            if old_income is not None and old_income == period_income and common_tax is not None else None}
        rows[decision].append(result)

    details, summary = [], []
    for cohort in tangible:
        decision = cohort["decisionAt"]
        counts = Counter()
        fields = {"trailingPretaxAmortization": "pairedPretax", "trailingFiledAfterTaxAmortization": "pairedAfterTax",
                  "commonIncomeAfterAmortizationAddback": "pairedAdjustedCommonIncome"}
        for row in rows[decision]:
            counts["pairedTangible"] += 1
            for field, key_name in fields.items():
                complete = all(row[side][field] is not None for side in frozen)
                counts[key_name] += complete
                if field == "commonIncomeAfterAmortizationAddback":
                    counts["adjustedCommonIncomeWithBothBankLinks"] += complete and row["bothBankLinksAndEarnings"]
        dates = {k: cohort[k] for k in ("decisionAt", "formationPeriod", "targetPeriod")}
        details.append({**dates, "cases": rows[decision]})
        summary.append({**dates, **{k: counts[k] for k in ("pairedTangible", *fields.values(), "adjustedCommonIncomeWithBothBankLinks")}})
    with args.output.open("x") as handle:
        json.dump({"schemaVersion": 1, "mode": "bank-nonservicing-amortization-reconciliation", "dependencySha256": dependencies,
                   "policy": "Use original non-servicing expense evidence scoped to intangible assets removed from book. Accept "
                             "filed net-of-tax arithmetic only when a single adjustment closes to filed income. Combine original "
                             "full year and like-for-like interim periods. Add back to common earnings only when all original "
                             "opening amounts match verified common earnings. Other book movements remain outstanding.",
                   "sourceCodeSha256": {str(path.name): SOURCE.digest(path.read_bytes()) for path in
                       (HERE, Path(PARSER.__file__), Path(BANK.__file__), Path(SOURCE.__file__),
                        Path(SOURCE.PARSER), Path(SOURCE.NOTES_PARSER))},
                   "sourceAccessionsRequested": len(requests), "sourceAccessionsRead": len(files),
                   "documents": SOURCE.store(files), "detail": SOURCE.store(details), "formations": summary}, handle, indent=2)
        handle.write("\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--html-dir", type=Path, default=Path(".valuation-backtest/bank-roster/eps-sources"))
    parser.add_argument("--source-receipt", type=Path, help="Replay with hashed original HTML objects")
    run(parser.parse_args())
