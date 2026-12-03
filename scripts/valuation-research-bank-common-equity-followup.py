"""Attach filing-time trailing common earnings and tangible book to newly recovered KRE pairs."""

import argparse
from collections import Counter
from functools import lru_cache
import importlib.util
import json
from pathlib import Path


HERE = Path(__file__).resolve()


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE.with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


COMMON = load("valuation-research-bank-common-equity-supplement")
SUPPLEMENT = load("valuation-research-bank-tangible-supplement")
SOURCE, BANK = COMMON.SOURCE, SUPPLEMENT.BANK
TANGIBLE, TABLES = BANK.TANGIBLE, COMMON.TABLES
SIDES = ("formation", "target")
COMMON_RECEIPT = "bank-common-equity-supplement-receipt"
TANGIBLE_FIRST = "bank-tangible-receipt"
TANGIBLE_RECOVERY = "bank-tangible-recovery-receipt"
TANGIBLE_LAST = "bank-tangible-supplement-receipt"
NOTES_FREEZE = "bank-earnings-notes-freeze"
NOTES_OBSERVED = "bank-earnings-notes-observed"


def tangible_proof(raw_documents, facts, period, book, shares, annual):
    original, recoveries = [], []
    assets = facts.get("Assets", [])
    for raw, source in raw_documents:
        reports, balances = TANGIBLE.inspect(TABLES, raw, period, book, assets[0] if len(assets) == 1 else None)
        retention = TANGIBLE.INCLUDES_SERVICING.search(" ".join(SOURCE.NOTES.visible_blocks(raw)))
        booked = {item["amount"] for candidate in balances for item in candidate["deductions"] if item["kind"] == "servicing"}
        for kind, candidates in (("reported", reports), ("balance", balances)):
            for candidate in candidates:
                if kind == "balance" and not candidate["completeIntangiblePresentation"]:
                    continue
                separately_booked = booked if kind == "balance" or not any(
                    item["kind"] in ("other", "combined") for item in candidate["deductions"]
                ) else set()
                proof = BANK.canonical(candidate, book, facts, retention, separately_booked)
                original.append((kind, {**candidate, "document": source, **proof}))
        if any(proof["status"] == "reconciled" for _, proof in original):
            continue
        tables = TABLES.FilingTables(raw).tables
        visible = " ".join(SOURCE.NOTES.visible_blocks(raw))
        first = SUPPLEMENT.PRIOR.statement_recovery(tables, visible, period, book, shares, facts, annual)
        strong = [first] if first["status"] == "reconciled" else []
        extra = SUPPLEMENT.reconcile_original(raw, period, book, shares, facts)
        if extra["status"] == "reconciled":
            strong.append(extra)
        recoveries.extend({**proof, "document": source} for proof in strong)
    if len({proof["reported"] for _, proof in original if "reported" in proof}) > 1:
        return {"status": "conflicting-original-issuer-tangible-book-bridges"}
    candidates = [proof for _, proof in original if proof["status"] == "reconciled"] + recoveries
    values = {proof["tangibleCommonEquity"] for proof in candidates}
    if len(values) == 1:
        value = candidates[0]["tangibleCommonEquity"]
        return {"status": "reconciled", "tangibleCommonEquity": value, "tangibleBookPerFiscalShare": value / shares,
                "proof": candidates[0]}
    if values:
        return {"status": "conflicting-original-tangible-equity-measurements"}
    return {"status": "original-tangible-intangible-or-servicing-scope-unresolved" if raw_documents
            else "frozen-original-filing-body-unavailable"}


def issuer_coverage(original, earlier, recent, details):
    keys, by_decision = set(), Counter()
    ledgers = [(original, lambda case: case["bothBankLinksAndEarnings"] and all(
        case[side]["status"] == "reconciled" for side in SIDES)),
        (earlier, lambda case: case["additionalMatchedHistory"]),
        (recent, lambda case: case["additionalMatchedHistory"])]
    for ledger, eligible in ledgers:
        for group in json.loads(SOURCE.archived(ledger["detail"])):
            decision = group["decisionAt"]
            for row in group["cases"]:
                if not eligible(row):
                    continue
                identity = decision, *SOURCE.key(row)
                if identity in keys:
                    raise ValueError(f"Duplicate previously reconciled tangible history {identity}")
                keys.add(identity)
                by_decision[decision] += 1
    if by_decision != Counter({group["decisionAt"]: group["totalMatchedHistories"] for group in recent["formations"]}):
        raise ValueError("Earlier tangible-equity totals differ from the archived histories")
    previous = {cik for _, cik, _ in keys}
    for group in details:
        for row in group["cases"]:
            if row["additionalMatchedHistory"]:
                identity = group["decisionAt"], *SOURCE.key(row)
                if identity in keys:
                    raise ValueError(f"Duplicate additional tangible history {identity}")
                keys.add(identity)
    return {"matchedHistories": len(keys), "previousDistinctIssuers": len(previous),
            "distinctIssuers": len({cik for _, cik, _ in keys}), "matchedFormationQuarters": len({decision for decision, _, _ in keys})}


def run(html_dir, registered, *, tangible_fallback=None, earnings_fallback=None):
    checksums = {}

    def receipt(name):
        value, checksums[name] = SOURCE.receipt(name)
        return value

    common, freeze, observed, earnings, notes_first, notes_second, tangible_first, tangible_recovery, tangible_last = (
        receipt(name) for name in (COMMON_RECEIPT, COMMON.FREEZE, COMMON.OBSERVED, COMMON.BANK_EARNINGS, NOTES_FREEZE,
                                   NOTES_OBSERVED, TANGIBLE_FIRST, TANGIBLE_RECOVERY, TANGIBLE_LAST))
    if (any(common["dependencySha256"][name] != checksums[name] for name in (COMMON.FREEZE, COMMON.OBSERVED, COMMON.BANK_EARNINGS))
            or tangible_last["dependencySha256"][TANGIBLE_FIRST] != checksums[TANGIBLE_FIRST]
            or tangible_last["dependencySha256"][TANGIBLE_RECOVERY] != checksums[TANGIBLE_RECOVERY]
            or earnings["dependencySha256"][NOTES_FREEZE] != checksums[NOTES_FREEZE]
            or earnings["dependencySha256"][NOTES_OBSERVED] != checksums[NOTES_OBSERVED]):
        raise ValueError("Mixed original filing or bank analysis receipts")
    original_rows = {"formation": COMMON.indexed_rows(freeze, "rows"),
                     "target": COMMON.indexed_rows(observed, "cases", horizon=5)}
    old_parts = {side: {(g["decisionAt"], *SOURCE.key(row), part["accession"], part["start"], part["end"]): part["value"]
                       for g in json.loads(SOURCE.archived(ledger["detail"])) for row in g["additions"]
                       for part in row["recovered"]}
                 for side, ledger in (("formation", notes_first), ("target", notes_second))}
    sources = {**notes_first["originalDocuments"], **notes_second["originalDocuments"]}
    for receipt_value in (earnings, tangible_first, common):
        sources.update(json.loads(SOURCE.archived(receipt_value["documents"])))
    sources.update(tangible_last["restoredOriginals"])
    sources.update(registered)
    used = {}

    @lru_cache(maxsize=8)
    def original_content(cik, accession, url):
        pinned = sources.get(accession)
        if pinned:
            if pinned["cik"] != cik or pinned["source"] != url:
                raise ValueError(f"Filing registration changed for {accession}")
            raw = SOURCE.archived(pinned["compressedSha256"])
            if SOURCE.digest(raw) != pinned["originalSha256"]:
                raise ValueError(f"Filing checksum changed for {accession}")
        else:
            path = html_dir / (accession + ".gz")
            if not path.exists():
                return []
            raw, checksum = SOURCE.stage_html(path)
            pinned = {"cik": cik, "source": url, "originalSha256": SOURCE.digest(raw), "compressedSha256": checksum}
        used[accession] = pinned
        originals = [(raw, pinned["source"])] if raw else []
        if exhibit := pinned.get("incorporatedExhibit"):
            raw_exhibit = SOURCE.archived(exhibit["compressedSha256"])
            if SOURCE.digest(raw_exhibit) != exhibit["originalSha256"]:
                raise ValueError(f"Incorporated exhibit checksum changed for {accession}")
            originals.append((raw_exhibit, exhibit["source"]))
        return originals

    @lru_cache(maxsize=10)
    def issuer(cik):
        ref = freeze["sources"][cik]["facts.json.gz"]
        data = json.loads(SOURCE.archived(ref))
        if int(data["cik"]) != int(cik):
            raise ValueError(f"Frozen company facts differ for {cik}")
        return ref, data["facts"]["us-gaap"]

    def originals(identity, filing, side):
        if not SOURCE.eligible(filing, identity[0], side) or not SOURCE.safe_source(identity[1], filing):
            raise ValueError(f"Inadmissible original document for {identity} {side}")
        return original_content(identity[1], filing["accession"], filing["source"])

    def earnings_endpoint(identity, side, original_row, facts, earlier):
        if earlier is not None:
            return {"status": "preserved-earlier-trailing-earnings", "trailingCommonEarnings": earlier}
        windows = SOURCE.window(original_row, "filing" if side == "formation" else side)
        amounts, proofs = {}, {}
        for name, filing, start, end, quarters, collected in windows:
            accession = filing["accession"]
            known = collected["value"] if collected else old_parts[side].get((*identity, accession, start, end))
            if known is not None:
                amounts[name] = known
                continue
            candidates = []
            for raw, url in originals(identity, filing, side):
                embedded_end = filing["periodEnd"] if url != filing["source"] and filing["form"] == "10-K" else None
                rows = TABLES.candidates(raw, {(end, quarters)}, incorporated_annual_end=embedded_end)
                notes = SOURCE.NOTES.find_note_evidence(raw)
                proof = SOURCE.corroborate(rows, facts, accession, start, end) if rows else SOURCE.note_proof(
                    notes, facts, accession, start, end, filing["periodEnd"])
                if not rows and proof is None and earnings_fallback:
                    proof = earnings_fallback(raw, facts, accession, start, end, quarters)
                if proof:
                    candidates.append({**proof, "periodEnd": end, "periodStart": start, "document": url, "filing": filing})
            if len({proof["amount"] for proof in candidates}) == 1:
                proofs[name] = candidates[0]
                amounts[name] = proofs[name]["amount"]
        value = None
        if set(amounts) == {"current", "comparative", "annual"}:
            value = amounts["annual"] + amounts["current"] - amounts["comparative"]
        elif len(windows) == 1 and windows[0][4] == 4 and "current" in amounts:
            value = amounts["current"]
        return {"status": "reconciled" if value is not None else "trailing-current-comparative-and-annual-earnings-unresolved",
                "trailingCommonEarnings": value, "components": amounts, "newFilingProofs": proofs}

    prior_counts = {row["decisionAt"]: row["totalMatchedHistories"] for row in tangible_last["formations"]}
    details, formations = [], []
    for group in json.loads(SOURCE.archived(common["detail"])):
        decision = group["decisionAt"]
        cases, counts = [], Counter()
        for case in group["cases"]:
            if not case["newBothEndpointBookAndShares"]:
                continue
            identity = decision, *SOURCE.key(case)
            if not case["relationship"]["bothEndpointBankLinks"]:
                raise ValueError(f"New qualification does not close regulatory links at {identity}")
            facts_hash, facts = issuer(identity[1])
            endpoints = {}
            for side in SIDES:
                row = original_rows[side][identity]
                filing = row["filing" if side == "formation" else side]
                period = filing["periodEnd"]
                tagged = BANK.exact_facts(facts, filing["accession"], period, ("Assets", *BANK.TAGS.values(), *BANK.SERVICING_TAGS))
                fixed = {tag: list(map(int, values)) for tag, values in tagged.items()}
                book, shares = case["commonBook"][side], case["fiscalShares"][side]
                raw_documents = originals(identity, filing, side)
                annual = filing["form"] == "10-K"
                tangible = tangible_proof(raw_documents, fixed, period, book, shares, annual)
                if tangible_fallback and tangible["status"] == "original-tangible-intangible-or-servicing-scope-unresolved":
                    tangible = tangible_fallback(raw_documents, fixed, identity[1], period, book, shares, annual) or tangible
                trailing = earnings_endpoint(identity, side, row, facts, case["earlierTrailingCommonEarnings"][side])
                endpoints[side] = {"filing": filing, "commonBook": book, "fiscalShares": shares,
                                   "companyFactsSha256": facts_hash, "instantTaggedDollars": fixed,
                                   "tangible": tangible, "earnings": trailing}
            tangible_pair = all(row["tangible"]["status"] == "reconciled" for row in endpoints.values())
            earning_pair = all(row["earnings"]["trailingCommonEarnings"] is not None for row in endpoints.values())
            counts["screenedNewBookAndShareHistories"] += 1
            counts["pairedTrailingEarnings"] += earning_pair
            counts["pairedTangibleBook"] += tangible_pair
            counts["additionalMatchedHistories"] += earning_pair and tangible_pair
            cases.append({**{name: case[name] for name in ("ticker", "cik", "key", "relationship")},
                          "additionalMatchedHistory": earning_pair and tangible_pair, **endpoints})
        dates = {field: group[field] for field in ("decisionAt", "formationPeriod", "targetPeriod")}
        formations.append({**dates, "previouslyReconciled": prior_counts[decision], **{name: counts[name] for name in (
            "screenedNewBookAndShareHistories", "pairedTrailingEarnings", "pairedTangibleBook", "additionalMatchedHistories")},
            "totalMatchedHistories": prior_counts[decision] + counts["additionalMatchedHistories"]})
        details.append({**dates, "cases": cases})
    if not set(registered) <= set(used):
        raise ValueError("Unused archived source registration")
    coverage = issuer_coverage(tangible_first, tangible_recovery, tangible_last, details)
    if coverage["matchedHistories"] != sum(row["totalMatchedHistories"] for row in formations):
        raise ValueError("The distinct issuer inventory disagrees with the formation totals")
    return {"schemaVersion": 1, "mode": "common-equity-supplement-five-year-measurement-followup",
            "dependencySha256": checksums, "formations": formations, "sourceAccessionsRead": len(used),
            "issuerCoverageWithEarningsAndTangibleBook": coverage,
            "additionalMatchedHistories": sum(row["additionalMatchedHistories"] for row in formations),
            "detail": SOURCE.store(details), "documents": SOURCE.store(used)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--html-dir", type=Path, default=Path(".valuation-backtest/bank-roster/common-equity-sources"))
    parser.add_argument("--source-receipt", type=Path, help="Reuse the frozen original filing bodies")
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-common-equity-followup-receipt.json"))
    args = parser.parse_args()
    registered = json.loads(SOURCE.archived(json.loads(args.source_receipt.read_bytes())["documents"])) if args.source_receipt else {}
    report = run(args.html_dir, registered)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({key: report[key] for key in (
        "sourceAccessionsRead", "additionalMatchedHistories", "issuerCoverageWithEarningsAndTangibleBook", "formations")}, indent=2))
