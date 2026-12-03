"""Replay filed non-servicing amortization for the 76 later bank histories."""

import argparse
from collections import Counter, defaultdict
from datetime import date
from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re


SPEC = importlib.util.spec_from_file_location("bank_amortization", Path(__file__).with_name(
    "valuation-research-bank-amortization.py"))
BASE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BASE)
SOURCE = BASE.SOURCE
FILING_SCOPE = "bank-filing-scope-credit-capital-receipt"
RECOVERED = "bank-recovered-credit-capital-receipt"
BOOK = "bank-filing-scope-recovery-receipt"
FUNDAMENTALS = "bank-fundamentals-freeze"
PROVISIONS = "bank-filing-scope-provision-supplement-receipt"
ORIGINALS = {
    "bank-filing-scope-equity-rollforward-receipt": "sources",
    "bank-recovered-equity-rollforward-receipt": "sources",
    BOOK: "documents",
    "bank-tangible-receipt": "documents",
    "bank-amortization-receipt": "documents",
}
CORE_DEPOSIT_POLICY = re.compile(
    r"\bOther intangible assets consist of core deposit intangible assets arising from business combinations "
    r"and are amortized using an accelerated method over their estimated useful lives\.", re.I)


def cohort_index(cohorts, collection, cik_for):
    return {(cohort["decisionAt"], cik_for(row)): row for cohort in cohorts for row in cohort[collection]}


def fiscal_quarters(period):
    return date.fromisoformat(period).month // 3


def original_document(accession, cik, filing, documents, supplemental, directory):
    source, pinned = filing["source"], documents.get(accession) or supplemental.get(accession)
    if pinned:
        if pinned["source"] != source or pinned.get("cik", cik) != cik:
            raise ValueError(f"Archived amortization source differs from the frozen filing: {accession}")
    else:
        raw, digest = SOURCE.stage_html(directory / (accession + ".html.gz"))
        supplemental[accession] = pinned = {"source": source, "cik": cik, "compressedSha256": digest,
                                           "originalSha256": SOURCE.digest(raw)}
    exhibit = pinned.get("incorporatedExhibit")
    return [pinned, exhibit] if exhibit else [pinned]


def core_deposit_note(raw):
    blocks = SOURCE.NOTES.visible_blocks(raw)
    if any(BASE.PARSER.SERVICING_MIX.search(block) for block in blocks):
        return None
    for block in blocks:
        if found := CORE_DEPOSIT_POLICY.search(block):
            return {"basis": "filed-nonservicing-intangible-class-disclosure", "excerpt": found[0]}
    return None


def reviewed_component(facts, filing, component, evidence, common):
    start, end = component["periodStart"], component["periodEnd"]
    access = filing["accession"]

    def tagged(tag):
        return SOURCE.fact_values(facts, tag, "USD", access, start, end)

    if common is None:
        basic = tagged("NetIncomeLossAvailableToCommonStockholdersBasic")
        if len(basic) == 1:
            [common] = basic
    result = BASE.component(evidence, tagged(BASE.AMORTIZATION), set().union(*(tagged(tag) for tag in BASE.SERVICING)),
                            tagged("NetIncomeLoss"), common)
    return {"filing": filing, "start": start, "end": end, "commonEarningsUsd": int(common) if common is not None else None,
            **result}


def replay(directory, saved=None):
    hashes = {}

    def load(name):
        report, hashes[name] = SOURCE.receipt(name)
        return report

    def detail(report):
        return json.loads(SOURCE.archived(report["detail"]))

    originals = {}
    for name, field in ORIGINALS.items():
        for accession, document in json.loads(SOURCE.archived(load(name)[field])).items():
            prior = originals.get(accession)
            if prior and prior["source"] != document["source"]:
                raise ValueError(f"Original source identity differs across receipts: {accession}")
            merged = {**prior, **document} if prior else document
            originals[accession] = merged
    originals.update(load(PROVISIONS)["supplementalDocuments"])
    fundamentals, outcomes = load(FUNDAMENTALS), load("bank-fundamentals-observed")
    if outcomes["freezeSha256"] != hashes[FUNDAMENTALS]:
        raise ValueError("The current and historical common earnings use different frozen ledgers")
    earnings = cohort_index(detail(load("bank-earnings-bridge-receipt")), "cases", lambda row: row["cik"])
    shares = cohort_index(detail(load("bank-share-bridge-receipt")), "cases", lambda row: row["formation"]["cik"])
    recovered_book = cohort_index(detail(load(BOOK)), "cases", lambda row: row["cik"])
    windows = {
        "formation": cohort_index(detail(fundamentals), "rows", lambda row: row["cik"]),
        "target": cohort_index((row for row in detail(outcomes) if row["horizon"] == 5), "cases", lambda row: row["cik"]),
    }
    note_proofs = {}
    for side, name in (("formation", "bank-earnings-notes-freeze"), ("target", "bank-earnings-notes-observed")):
        note_proofs[side] = cohort_index(detail(load(name)), "additions", lambda row: row["cik"])

    cohorts = {}
    requests, unique_filings = defaultdict(set), {}
    for name in (FILING_SCOPE, RECOVERED):
        credit = load(name)
        if credit["dependencySha256"][FUNDAMENTALS] != hashes[FUNDAMENTALS]:
            raise ValueError("Credit evidence differs from the frozen amortization universe")
        cohorts[name] = detail(credit)
        for row in cohorts[name]:
            for side, group in row["consolidatedCreditProvision"].items():
                for item in group["periodComponents"].values():
                    filing = item["filing"]
                    cik, accession = row["cik"], filing["accession"]
                    if not SOURCE.safe_source(cik, filing) or not SOURCE.eligible(filing, row["decisionAt"], side):
                        raise ValueError(f"An original amortization filing is outside its verified scope: {accession}")
                    if unique_filings.setdefault(accession, (cik, filing)) != (cik, filing):
                        raise ValueError(f"The filing identity differs between bank histories: {accession}")
                    end = item["periodEnd"]
                    if item["periodStart"] != f"{end[:4]}-01-01" or date.fromisoformat(end).month % 3:
                        raise ValueError(f"The frozen amortization period must use a calendar fiscal quarter: {accession}")
                    requests[accession].add((end, fiscal_quarters(end)))

    if saved and saved["dependencySha256"] != hashes:
        raise ValueError("The amortization supplement replay uses different frozen evidence")
    supplemental = json.loads(SOURCE.archived(saved["supplementalDocuments"])) if saved else {}
    parsed, documents = defaultdict(list), {}
    for accession, periods in sorted(requests.items()):
        cik, filing = unique_filings[accession]
        available = original_document(accession, cik, filing, originals, supplemental, directory)
        documents[accession] = available
        for source in available:
            raw = SOURCE.archived(source["compressedSha256"])
            if SOURCE.digest(raw) != source["originalSha256"]:
                raise ValueError(f"Original amortization filing changed: {accession}")
            fiscal_year = filing["periodEnd"] if filing["form"] == "10-K" else None
            note, servicing, evidence = BASE.PARSER.inspect(SOURCE, raw, sorted(periods), fiscal_year)
            if note is None and int(cik) == 354647:
                note = core_deposit_note(raw)
            for (end, _), period in evidence.items():
                parsed[accession, end].append((source["source"], note, servicing, period))

    @lru_cache(maxsize=20)
    def issuer(cik):
        data = json.loads(SOURCE.archived(fundamentals["sources"][cik]["facts.json.gz"]))
        if int(data["cik"]) != int(cik):
            raise ValueError("Original company facts identify a different issuer")
        return data["facts"]["us-gaap"]

    output, counts = [], Counter()
    for cohort, rows in cohorts.items():
        for row in rows:
            key = row["decisionAt"], row["cik"]
            revised = earnings.get(key, {})
            record = {"cohort": cohort, "decisionAt": key[0], "cik": key[1], "ticker": row["ticker"]}
            for side, group in row["consolidatedCreditProvision"].items():
                components = group["periodComponents"]
                current = components["current"]
                frozen = windows[side][key]
                source_field = "filing" if side == "formation" else side
                if frozen[source_field] != current["filing"]:
                    raise ValueError(f"Amortization and common earnings use different endpoint filings: {key}")
                opening = {(filing["accession"], start, end): known["value"]
                           for _, filing, start, end, _, known in SOURCE.window(frozen, source_field) if known}
                recoveries = note_proofs[side].get(key, {}).get("recovered", [])
                opening.update({(part["accession"], part["start"], part["end"]): part["value"] for part in recoveries})
                for kind, proof in revised.get("additions", {}).get(side, {}).get("evidence", {}).items():
                    opening[proof["accession"], proof["start"], proof["end"]] = (
                        revised["additions"][side]["components"][kind])
                anchor = revised.get("earnings", {}).get(side, shares[key][side]["earnings"])
                if cohort == FILING_SCOPE and key in recovered_book:
                    book = recovered_book[key][side]["earnings"]
                    if book.get("trailingCommonEarnings") is not None:
                        anchor = book["trailingCommonEarnings"]
                    for kind, proof in book.get("newFilingProofs", {}).items():
                        opening[proof["filing"]["accession"], proof["periodStart"], proof["periodEnd"]] = book["components"][kind]
                if anchor is None:
                    raise ValueError(f"Amortization cohort lacks verified trailing common earnings: {key}")
                verified = {}
                for kind, spec in components.items():
                    filing = spec["filing"]
                    access, start, end = filing["accession"], spec["periodStart"], spec["periodEnd"]
                    verified[kind] = reviewed_component(issuer(key[1]), filing, spec, parsed[access, end],
                                                        opening.get((access, start, end)))
                quarters = fiscal_quarters(current["periodEnd"])
                gross = BASE.trailing(quarters, verified, lambda part: part.get("pretax"))
                net = BASE.trailing(quarters, verified, lambda part: (part.get("filedNetProof") or {}).get("afterTax"))
                common_basis = BASE.trailing(quarters, verified, lambda part: (part.get("filedNetProof") or {}).get("afterTax")
                                             if part.get("commonBasisMatched") else None)
                common_income = BASE.trailing(quarters, verified, lambda part: part.get("commonEarningsUsd"), nonnegative=False)
                if gross is None or net is None or net > gross:
                    net = common_basis = None
                adjusted = anchor + common_basis if common_basis is not None and anchor == common_income else None
                record[side] = {"periodComponents": verified, "trailingPretaxAmortizationUsd": gross,
                                "trailingFiledAfterTaxAmortizationUsd": net, "trailingFrozenCommonEarningsUsd": anchor,
                                "trailingComponentCommonEarningsUsd": common_income,
                                "commonIncomeAfterAmortizationAddbackUsd": adjusted}
                counts["endpointsReviewed"] += 1
            counts["historiesReviewed"] += 1
            for field, label in (("trailingPretaxAmortizationUsd", "Pretax"),
                                 ("trailingFiledAfterTaxAmortizationUsd", "AfterTax"),
                                 ("commonIncomeAfterAmortizationAddbackUsd", "AdjustedCommonEarnings")):
                complete = sum(record[side][field] is not None for side in windows)
                counts[f"endpointsWith{label}"] += complete
                counts[f"historiesWithPaired{label}"] += complete == 2
            output.append(record)
    return {"schemaVersion": 1, "mode": "bank-nonservicing-amortization-supplement",
            "dependencySha256": hashes, "counts": dict(counts), "originalFilingsRead": len(documents),
            "policy": "Use the original fiscal periods and non-servicing expense scope. Preserve mortgage servicing in "
                      "earnings. Add a separately proved net-of-tax expense back to common earnings only when the "
                      "filed components reconcile to frozen trailing common earnings.",
            "documents": SOURCE.store(documents), "supplementalDocuments": SOURCE.store(supplemental),
            "detail": SOURCE.store(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/amortization-expansion"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-amortization-supplement-receipt.json"))
    args = parser.parse_args()
    saved = json.loads(args.source_receipt.read_bytes()) if args.source_receipt else None
    result = replay(args.directory, saved)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
