"""Recover missed bank amortization from the original filed presentation."""

import argparse
from collections import Counter
from datetime import date
from functools import lru_cache
import json
from pathlib import Path
import re
import runpy


HERE = Path(__file__).resolve()
SUPPLEMENT = runpy.run_path(str(HERE.with_name("valuation-research-bank-amortization-supplement.py")))
BASE, SOURCE = SUPPLEMENT["BASE"], SUPPLEMENT["SOURCE"]
CDI_LABEL = re.compile(r"(?:amortization of core deposit intangible(?:s| assets?)?|"
                       r"core deposit intangible(?:s| assets?)? amortization)", re.I)
OTHER_LABEL = re.compile(r"amortization of core deposit and other intangibles", re.I)
SERVICING_NET = re.compile(r"The amortization of (?:loan servicing rights|loans? servicing fees) "
                           r"is netted against loan servicing fee income\s*\.", re.I)
SLEEVES = ("formation", "target")
METRICS = {
    "PretaxAmortization": "trailingPretaxAmortization",
    "FiledAfterTaxAmortization": "trailingFiledAfterTaxAmortization",
    "AdjustedCommonIncome": "commonIncomeAfterAmortizationAddback",
}


def original_amounts(raw, periods, source):
    """Read the named line on a consolidated income or operating cash statement."""
    table_reader = SOURCE.TABLES
    servicing = next((block for block in SOURCE.NOTES.visible_blocks(raw) if SERVICING_NET.search(block)), None)
    for ordinal, table in enumerate(table_reader.FilingTables(raw).tables, 1):
        lines = [row for row in table if row]
        labels = [row[0][2] for row in lines]
        operating = any(re.fullmatch(r"operating activities:?", label, re.I) for label in labels)
        income = (any(re.fullmatch(r"interest income:?", label, re.I) for label in labels)
                  and any(re.fullmatch(r"net income(?: \(loss\))?", label, re.I) for label in labels))
        if not (operating or income):
            continue
        for index, label in enumerate(labels):
            if not (CDI_LABEL.fullmatch(label) or (operating and servicing and OTHER_LABEL.fullmatch(label))):
                continue
            headers = lines[:index]
            scale = {table_reader.SCALES[match[1].lower()] for row in headers for _, _, cell in row
                     if (match := table_reader.SCALE.search(cell))}
            if len(scale) != 1:
                continue
            multiplier, = scale
            cells = lines[index][1:]
            for cell_index, (column, _, _) in enumerate(cells):
                if not (amount := table_reader.number(cells, cell_index)) or amount[0] < 0:
                    continue
                period = next((period for period in periods
                               if BASE.PARSER.matching_period(table_reader, headers, column, period)), None)
                if period is None or amount[0] * multiplier != int(amount[0] * multiplier):
                    continue
                yield period, {"amount": int(amount[0] * multiplier), "printed": amount[1], "scale": multiplier,
                               "label": label, "source": source, "table": ordinal, "column": column + 1,
                               "basis": "dated-operating-cash-statement" if operating else "dated-income-statement",
                               "separateServicingPolicy": servicing if OTHER_LABEL.fullmatch(label) else None}


def archived_filing(documents, filing, cik):
    original, = (doc for doc in documents[filing["accession"]] if doc["source"] == filing["source"])
    raw = SOURCE.archived(original["compressedSha256"])
    if original.get("cik", cik) != cik or SOURCE.digest(raw) != original["originalSha256"]:
        raise ValueError(f"Changed original SEC document: {filing['accession']}")
    return raw, original


def glacier(raw, source, period, tagged):
    proof = [sample for _, sample in original_amounts(raw, (period,), source)]
    if not proof or {sample["amount"] for sample in proof} != tagged or len(tagged) != 1:
        return None
    return {"pretax": proof[0]["amount"], "pretaxProof": proof, "filedNetProof": None}


def cvb(raw, source, period, tagged, servicing, parent, common):
    note, servicing_discussed, amounts = BASE.PARSER.inspect(SOURCE, raw, (period,), period[0])
    blocks = SOURCE.NOTES.visible_blocks(raw)
    if note is None and not any(BASE.PARSER.SERVICING_MIX.search(block) for block in blocks):
        policy = SUPPLEMENT["CORE_DEPOSIT_POLICY"]
        scope = next((block for block in blocks if policy.fullmatch(re.sub(r"\s+\.$", ".", block))), None)
        if scope:
            note = {"basis": "filed-nonservicing-intangible-class-disclosure", "excerpt": scope}
    return BASE.component([(source, note, servicing_discussed, amounts[period])], tagged, servicing, parent, common)


def replay():
    hashes = {}

    def load(name):
        report, hashes[name] = SOURCE.receipt(name)
        return report

    def archive(report, field):
        return json.loads(SOURCE.archived(report[field]))

    base = load("bank-amortization-receipt")
    supplement = load("bank-amortization-supplement-receipt")
    fundamentals = load(SUPPLEMENT["FUNDAMENTALS"])
    documents = archive(supplement, "documents")
    filings, originals_read = {}, {}

    @lru_cache(maxsize=2)
    def company_facts(cik):
        data = json.loads(SOURCE.archived(fundamentals["sources"][cik]["facts.json.gz"]))
        if int(data["cik"]) != int(cik):
            raise ValueError(f"Original facts belong to a different issuer: {cik}")
        return data["facts"]["us-gaap"]

    @lru_cache(maxsize=None)
    def recover(cik, ticker, accession, start, end, common):
        filing = filings[accession]
        raw, original = archived_filing(documents, filing, cik)
        originals_read[accession] = original
        period = end, SUPPLEMENT["fiscal_quarters"](end)
        facts = company_facts(cik)

        def values(tag):
            return SOURCE.fact_values(facts, tag, "USD", accession, start, end)

        tagged = values(BASE.AMORTIZATION)
        if ticker == "GBCI":
            result = glacier(raw, filing["source"], period, tagged)
        else:
            servicing = set().union(*(values(tag) for tag in BASE.SERVICING))
            result = cvb(raw, filing["source"], period, tagged, servicing, values("NetIncomeLoss"), common)
        return {**result, "originalSha256": original["originalSha256"]} if result and "pretax" in result else {}

    def reviewed_endpoint(row, sleeve):
        endpoint = row[sleeve]
        parts = endpoint["periodComponents"]
        current = parts["current"]["filing"]
        quarters = SUPPLEMENT["fiscal_quarters"](parts["current"]["end"])
        covered = {}
        for key, part in parts.items():
            filing, start, end = part["filing"], part["start"], part["end"]
            accession, cik = filing["accession"], row["cik"]
            if (not SOURCE.safe_source(cik, filing) or not SOURCE.eligible(filing, row["decisionAt"], sleeve)
                    or SOURCE.stamp(filing["acceptedAt"]) > SOURCE.stamp(current["acceptedAt"])
                    or filings.setdefault(accession, filing) != filing
                    or start != end[:4] + "-01-01" or date.fromisoformat(end).month % 3):
                raise ValueError(f"Original filing or fiscal period falls outside the frozen endpoint: {accession}")
            covered[key] = part
            if part.get("pretax") is not None:
                continue
            if recovered := recover(cik, row["ticker"], accession, start, end, part["commonEarningsUsd"]):
                covered[key] = {**part, **recovered,
                                "status": "reconciled" if recovered.get("filedNetProof") else "pretax-only"}
        gross = BASE.trailing(quarters, covered, lambda part: part.get("pretax"))
        net = BASE.trailing(quarters, covered, lambda part: (part.get("filedNetProof") or {}).get("afterTax"))
        if gross is None or net is None or net > gross:
            net = None
        return {"PretaxAmortization": gross, "FiledAfterTaxAmortization": net,
                "AdjustedCommonIncome": endpoint["commonIncomeAfterAmortizationAddbackUsd"],
                "periodComponents": covered}

    rows, counts = [], Counter()
    all_rows = [(row["decisionAt"], case, "base") for row in archive(base, "detail")
                for case in row["cases"] if case["bothBankLinksAndEarnings"]]
    all_rows.extend((row["decisionAt"], row, "supplement") for row in archive(supplement, "detail"))
    for decision, row, cohort in all_rows:
        suffix = "Usd" if cohort == "supplement" else ""
        baseline = {sleeve: {name: row[sleeve][field + suffix] for name, field in METRICS.items()} for sleeve in SLEEVES}
        selected = baseline
        if cohort == "supplement" and row["ticker"] in {"GBCI", "CVBF"}:
            selected = {sleeve: reviewed_endpoint(row, sleeve) for sleeve in SLEEVES}
        for name in METRICS:
            prior = sum(baseline[sleeve][name] is not None for sleeve in SLEEVES)
            total = sum(selected[sleeve][name] is not None for sleeve in SLEEVES)
            if any(baseline[sleeve][name] is not None and baseline[sleeve][name] != selected[sleeve][name]
                   for sleeve in SLEEVES):
                raise ValueError(f"A previously reconciled {name} changed: {row['cik']} at {decision}")
            counts[f"endpointsWith{name}"] += total
            counts[f"historiesWithPaired{name}"] += total == 2
            counts[f"newEndpointsWith{name}"] += total - prior
            counts[f"newHistoriesWithPaired{name}"] += total == 2 and prior != 2
        rows.append({"decisionAt": decision, "cik": row["cik"], "ticker": row["ticker"],
                     "formation": selected["formation"], "target": selected["target"]})
    if len(rows) != 105 or len({(row["decisionAt"], row["cik"]) for row in rows}) != len(rows):
        raise ValueError("The amortization replay does not cover the 105 frozen matched bank histories")
    return {"schemaVersion": 1, "mode": "bank-nonservicing-amortization-original-layout", "dependencySha256": hashes,
            "sourceCodeSha256": SOURCE.digest(HERE.read_bytes()), "historiesReviewed": len(rows),
            "counts": dict(counts), "originalFilingsReread": len(originals_read),
            "documents": SOURCE.store(dict(sorted(originals_read.items()))),
            "policy": "For Glacier Bancorp, reconcile the dated named statement line to the exact-accession USD tag. "
                      "Require separate servicing policy for a combined core deposit and other-intangible line. "
                      "For CVB Financial, read the filed core-deposit policy despite spacing around its period and "
                      "keep the filed after-tax parent adjustment separate from common earnings.",
            "detail": SOURCE.store(rows)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    with parser.parse_args().output.open("x") as handle:
        result = replay()
        handle.write(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
