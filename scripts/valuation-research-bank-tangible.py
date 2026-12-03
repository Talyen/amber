"""Replay a consistent tangible common equity basis on original KRE filings."""

import argparse
from collections import Counter
from functools import lru_cache
from hashlib import sha256
import importlib.util
import json
from pathlib import Path


HERE = Path(__file__).resolve()


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, HERE.with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SOURCE = load_script("valuation-research-bank-earnings-bridge")
TANGIBLE = load_script("read-valuation-bank-tangible")
TAGS = {
    "goodwill": "Goodwill",
    "other": "IntangibleAssetsNetExcludingGoodwill",
    "combined": "IntangibleAssetsNetIncludingGoodwill",
}
SERVICING_TAGS = ("ServicingAsset", "ServicingAssetAtAmortizedValue", "ServicingAssetAtFairValueAmount")


def exact_facts(facts, accession, period, tags):
    return {tag: sorted(SOURCE.fact_values(facts, tag, "USD", accession, None, period)) for tag in tags}


def canonical(candidate, common_book, facts, printed_retention, booked_service=()):
    deductions = candidate["deductions"]
    summarized = {}
    for row in deductions:
        kind = row["kind"]
        summarized[kind] = summarized.get(kind, 0) + row["amount"]
    intangible_deduction = sum(value for kind, value in summarized.items() if kind in ("goodwill", "other", "combined", "specific"))
    scope = []
    separate = {summarized["servicing"]} if "servicing" in summarized else set(booked_service)
    for kind, tag in TAGS.items():
        expected = facts.get(tag, [])
        if len(expected) > 1:
            return {"status": "conflicting-original-tagged-balances"}
        if kind in summarized and expected and summarized[kind] != expected[0]:
            # A separately posted servicing asset can be included in the broader XBRL other-intangible tag.
            if kind == "goodwill" or len(separate) != 1 or summarized[kind] + min(separate) != expected[0]:
                return {"status": "statement-and-tagged-balances-disagree"}
            scope.append("tagged-intangible-total-includes-separately-presented-servicing")
    tagged_goodwill = facts.get(TAGS["goodwill"], [])
    tagged_other = facts.get(TAGS["other"], [])
    tagged_combined = facts.get(TAGS["combined"], [])
    full = tagged_combined or ([tagged_goodwill[0] + tagged_other[0]] if tagged_goodwill and tagged_other else [])
    if (tagged_goodwill and tagged_goodwill[0] > intangible_deduction) or (full and full[0] not in (
            intangible_deduction, intangible_deduction + (min(separate) if len(separate) == 1 else 0))):
        return {"status": "statement-and-tagged-balances-disagree"}
    services = {value for tag in SERVICING_TAGS for value in facts.get(tag, []) if value > 0}
    if "servicing" in summarized:
        scope.append("servicing-carrying-value-stated-separately")
    elif printed_retention:
        scope.append("filing-explicitly-retains-mortgage-servicing")
    elif booked_service:
        scope.append("servicing-presented-separately-on-balance-sheet")
    elif services:
        return {"status": "positive-servicing-disclosed-with-unresolved-deduction-scope"}
    else:
        scope.append("no-positive-servicing-balance-in-exact-filed-tags")
    remaining = common_book - intangible_deduction
    if not 0 < remaining <= common_book:
        return {"status": "nonpositive-or-invalid-tangible-common-equity"}
    return {"status": "reconciled", "tangibleCommonEquity": remaining, "intangiblesDeducted": intangible_deduction, "scope": scope}


def reconcile(book, shares, filings, balances):
    reviewed = []
    for origin, rows in (("issuer-reconciliation", filings), ("consolidated-balance-sheet", balances)):
        reviewed.extend({**candidate, **resolution, "origin": origin} for candidate, resolution in rows)
    if len({row["reported"] for row in reviewed if "reported" in row}) > 1:
        return {"status": "conflicting-reported-tangible-common-equity", "candidates": reviewed}
    admitted = [row for row in reviewed if row["status"] == "reconciled"]
    if len({row["tangibleCommonEquity"] for row in admitted}) > 1:
        return {"status": "conflicting-normalized-tangible-common-equity", "candidates": reviewed}
    if not admitted:
        return {"status": "deduction-scope-unresolved" if reviewed else "no-closed-dated-intangible-reconciliation",
                "candidates": reviewed}
    choice = admitted[0]
    return {"status": "reconciled", "commonBook": book, "fiscalShares": shares,
            "tangibleCommonEquity": choice["tangibleCommonEquity"],
            "tangibleBookPerFiscalShare": choice["tangibleCommonEquity"] / shares, "proof": choice}


def formation_rows(cohorts, row_field, filing_field):
    return {(cohort["decisionAt"], *SOURCE.key(row)): row[filing_field]
            for cohort in cohorts for row in cohort[row_field]}


def load_sources(args, earlier):
    known = {}
    for ledger in earlier:
        known.update(ledger)
    if args.source_receipt:
        previous = json.loads(args.source_receipt.read_bytes())
        known.update(json.loads(SOURCE.archived(previous["documents"])))
    return known


def run(args):
    checksums = {}

    def receipt(name):
        data, checksums[name] = SOURCE.receipt(name)
        return data

    first = receipt("bank-fundamentals-freeze")
    outcome = receipt("bank-fundamentals-observed")
    shares = receipt("bank-share-bridge-receipt")
    earnings = receipt("bank-earnings-bridge-receipt")
    initial_notes = receipt("bank-earnings-notes-freeze")
    observed_notes = receipt("bank-earnings-notes-observed")
    if (outcome["freezeSha256"] != checksums["bank-fundamentals-freeze"] or
            shares["dependencySha256"]["originalOutcomes"] != checksums["bank-fundamentals-observed"] or
            earnings["dependencySha256"]["bank-share-bridge-receipt"] != checksums["bank-share-bridge-receipt"]):
        raise ValueError("The tangible-equity inputs do not refer to the same frozen cohort")
    raw_filings = load_sources(args, (initial_notes["originalDocuments"], observed_notes["originalDocuments"],
                                      json.loads(SOURCE.archived(earnings["documents"]))))
    formation = formation_rows(json.loads(SOURCE.archived(first["detail"])), "rows", "filing")
    target = formation_rows((row for row in json.loads(SOURCE.archived(outcome["detail"])) if row["horizon"] == 5), "cases", "target")
    pairs = json.loads(SOURCE.archived(shares["detail"]))
    income = {(cohort["decisionAt"], *SOURCE.key(case)): case["earnings"]
              for cohort in json.loads(SOURCE.archived(earnings["detail"])) for case in cohort["cases"]}
    documents = {}

    @lru_cache(maxsize=12)
    def issuer_facts(cik):
        ref = first["sources"][cik]["facts.json.gz"]
        data = json.loads(SOURCE.archived(ref))
        if int(cik) != int(data["cik"]):
            raise ValueError(f"Original company facts disagree with CIK {cik}")
        return ref, data["facts"]["us-gaap"]

    def originals(accession, cik, source):
        pinned = raw_filings.get(accession)
        if pinned:
            if pinned["cik"] != cik or pinned["source"] != source:
                raise ValueError(f"Original source disagrees for {accession}")
            raw = SOURCE.archived(pinned["compressedSha256"])
            if SOURCE.digest(raw) != pinned["originalSha256"]:
                raise ValueError(f"Original source failed checksum for {accession}")
            yield raw, {k: pinned[k] for k in ("source", "originalSha256", "compressedSha256")}
            exhibit = pinned.get("incorporatedExhibit")
            if exhibit:
                contents = SOURCE.archived(exhibit["compressedSha256"])
                if SOURCE.digest(contents) != exhibit["originalSha256"]:
                    raise ValueError(f"Original exhibit failed checksum for {accession}")
                yield contents, {k: exhibit[k] for k in ("source", "originalSha256", "compressedSha256")}
        else:
            path = args.html_dir / (accession + ".html.gz")
            if path.exists():
                raw, checksum = SOURCE.stage_html(path)
                yield raw, {"source": source, "originalSha256": SOURCE.digest(raw), "compressedSha256": checksum}

    def examine(row, filing, decision, endpoint):
        cik = row["cik"]
        if not filing or not SOURCE.eligible(filing, decision, endpoint) or not SOURCE.safe_source(cik, filing):
            raise ValueError(f"Inadmissible original source for {cik} at {decision}")
        access = filing["accession"]
        book, count = row["book"], row["shares"]
        facts_ref, facts = issuer_facts(cik)
        fixed = exact_facts(facts, access, filing["periodEnd"], ("Assets", *TAGS.values(), *SERVICING_TAGS))
        assets = fixed["Assets"][0] if len(fixed["Assets"]) == 1 else None
        reports, statements = [], []
        for raw, document in originals(access, cik, filing["source"]):
            evidence = documents.setdefault(access, {"cik": cik, "period": filing["periodEnd"]})
            key = "incorporatedExhibit" if document["source"] != filing["source"] else None
            if key:
                evidence[key] = document
            else:
                evidence.update(document)
            stated, balance = TANGIBLE.inspect(SOURCE.TABLES, raw, filing["periodEnd"], book, assets)
            text = " ".join(SOURCE.NOTES.visible_blocks(raw))
            retention = TANGIBLE.INCLUDES_SERVICING.search(text)
            booked_service = {x["amount"] for candidate in balance for x in candidate["deductions"] if x["kind"] == "servicing"}
            eligible_balances = [candidate for candidate in balance if candidate["completeIntangiblePresentation"]]
            for destination, candidates in ((reports, stated), (statements, eligible_balances)):
                for candidate in candidates:
                    candidate.update({"source": document["source"], "servicingPolicyExcerpt": retention[0] if retention else None})
                    groups = {row["kind"] for row in candidate["deductions"]}
                    current_service = booked_service if destination is statements or not groups.intersection({"other", "combined"}) else set()
                    if current_service:
                        candidate["balanceSheetServicingAssets"] = sorted(current_service)
                    destination.append((candidate, canonical(candidate, book, fixed, retention, current_service)))
        proof = reconcile(book, count, reports, statements) if access in documents else {"status": "original-html-unavailable"}
        return {"filing": filing, "companyFactsSha256": facts_ref,
                "instantTaggedDollars": {tag: [int(x) for x in amounts] for tag, amounts in fixed.items() if amounts}, **proof}

    summaries = []
    details = []
    for cohort in pairs:
        decision = cohort["decisionAt"]
        rows = []
        counts = Counter()
        for case in cohort["cases"]:
            if not SOURCE.pair_has_capital(case):
                continue
            pair_key = decision, *SOURCE.key(case["formation"])
            reports = {side: examine(case[side], filings.get(pair_key), decision, side)
                       for side, filings in (("formation", formation), ("target", target))}
            earn = income.get(pair_key, {side: case[side]["earnings"] for side in reports})
            complete = all(value is not None for value in earn.values()) and case["relationship"]["bothEndpointBankLinks"]
            comparable_tangible = all(report["status"] == "reconciled" for report in reports.values())
            counts["pairedBookAndShares"] += 1
            counts["alignedTangiblePairs"] += comparable_tangible
            counts["incomeAndBankLinkPairs"] += complete
            counts["alignedTangibleIncomeAndBankLinkPairs"] += complete and comparable_tangible
            counts["endpointsReconciled"] += sum(report["status"] == "reconciled" for report in reports.values())
            rows.append({"cik": pair_key[1], "key": pair_key[2], "ticker": case["ticker"], "bothBankLinksAndEarnings": complete,
                         **reports})
        dates = {field: cohort[field] for field in ("decisionAt", "formationPeriod", "targetPeriod")}
        summaries.append({**dates, **{field: counts[field] for field in (
            "pairedBookAndShares", "alignedTangiblePairs", "incomeAndBankLinkPairs", "alignedTangibleIncomeAndBankLinkPairs",
            "endpointsReconciled")}})
        details.append({**dates, "cases": rows})
        print(dates["formationPeriod"], dict(counts), flush=True)
    result = {"schemaVersion": 1, "mode": "bank-tangible-common-equity-reconciliation",
              "policy": "Original common book less goodwill and other intangible carrying amounts, retaining separately "
                        "identified servicing assets. Require a closed filed tangible reconciliation or a dated consolidated "
                        "balance sheet with explicit broad intangible line items. Leave inconsistent totals and positive "
                        "servicing with unclear deduction scope unresolved. Per-share values retain fiscal-date share units.",
              "dependencySha256": checksums, "sourceCodeSha256": {path.name: sha256(path.read_bytes()).hexdigest() for path in
              (HERE, Path(TANGIBLE.__file__), Path(SOURCE.__file__), Path(SOURCE.PARSER), Path(SOURCE.NOTES_PARSER))},
              "documents": SOURCE.store(documents), "detail": SOURCE.store(details), "formations": summaries}
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")


if __name__ == "__main__":
    arguments = argparse.ArgumentParser(description=__doc__)
    arguments.add_argument("--output", type=Path, required=True)
    arguments.add_argument("--html-dir", type=Path, default=Path(".valuation-backtest/bank-roster/eps-sources"))
    arguments.add_argument("--source-receipt", type=Path, help="Use previously archived original filing objects")
    run(arguments.parse_args())
