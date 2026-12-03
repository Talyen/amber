"""Replay a dated bank common-earnings supplement against the frozen bank pairs."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
from functools import lru_cache
import gzip
from hashlib import sha256
import importlib.util
import json
from os import link
from pathlib import Path
import re
from zoneinfo import ZoneInfo


ROOT = Path("research/valuation")
OBJECTS = Path(".valuation-backtest/snapshots/objects")
PARSER = Path(__file__).with_name("read-valuation-bank-earnings-tables.py")
SPEC = importlib.util.spec_from_file_location("filed_common_earnings", PARSER)
TABLES = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TABLES)
NOTES_PARSER = Path(__file__).with_name("read-valuation-bank-eps-notes.py")
NOTES_SPEC = importlib.util.spec_from_file_location("filed_common_earnings_note", NOTES_PARSER)
NOTES = importlib.util.module_from_spec(NOTES_SPEC)
NOTES_SPEC.loader.exec_module(NOTES)
EASTERN = ZoneInfo("America/New_York")
EXHIBITS = {
    # The original 10-Ks incorporate the consolidated statements in Exhibit 13.
    "0000708955-14-000019": "q4201310-kexhibit13.htm",
    "0000708955-19-000020": "a201810-kexhibit13.htm",
    "0000708955-20-000011": "a201910-kexhibit13.htm",
}


def digest(body):
    return sha256(body).hexdigest()


def archived(ref):
    checksum = ref if isinstance(ref, str) else ref["sha256"]
    if not re.fullmatch(r"[a-f0-9]{64}", checksum):
        raise ValueError("Invalid archive digest")
    body = (OBJECTS / checksum).read_bytes()
    if digest(body) != checksum or (isinstance(ref, dict) and len(body) != ref["bytes"]):
        raise ValueError(f"Invalid archive object {checksum}")
    return gzip.decompress(body)


def store(body):
    packed = gzip.compress((json.dumps(body, separators=(",", ":")) + "\n").encode(), mtime=0)
    checksum = digest(packed)
    path = OBJECTS / checksum
    if not path.exists():
        with path.open("xb") as handle:
            handle.write(packed)
    return {"sha256": checksum, "bytes": len(packed)}


def receipt(name):
    body = (ROOT / (name + ".json")).read_bytes()
    return json.loads(body), digest(body)


def stage_html(path):
    compressed = path.read_bytes()
    raw = gzip.decompress(compressed)
    ref = digest(compressed)
    target = OBJECTS / ref
    if not target.exists():
        link(path, target)
    elif target.read_bytes() != compressed:
        raise ValueError(f"Existing filing object differs for {path.name}")
    return raw, ref


def key(row):
    return row["cik"], row["key"]


def pair_has_capital(pair):
    return all(row["book"] is not None and row["book"] > 0 and row["shares"] is not None and row["shares"] > 0
               for row in (pair["formation"], pair["target"]))


def window(row, filed_as):
    evidence = row["evidence"] if row else None
    filing = row[filed_as] if row else None
    if not evidence or not filing:
        return []
    fiscal = evidence["fiscalWindow"]
    result = [("current", filing, fiscal["start"], fiscal["end"], fiscal["quarters"], evidence["commonEarnings"])]
    if fiscal["quarters"] < 4:
        result.append(("comparative", filing, fiscal["comparativeStart"], fiscal["comparativeEnd"], fiscal["quarters"],
                       evidence["priorYearComparativeEarnings"]))
        annual = evidence["precedingAnnual"]
        if annual:
            result.append(("annual", annual["filing"], fiscal["comparativeStart"], annual["filing"]["periodEnd"], 4,
                           annual["commonEarnings"]))
    return result


def safe_source(cik, filing):
    accession = filing["accession"]
    return re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession) and re.fullmatch(
        rf"https://www\.sec\.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}/[a-zA-Z0-9_.-]+\.html?",
        filing["source"])


def stamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def eligible(filing, decision, side):
    accepted, cutoff = stamp(filing["acceptedAt"]), stamp(decision)
    if side == "target":
        return accepted > cutoff
    accepted_date = accepted.astimezone(EASTERN).date().isoformat()
    decision_date = cutoff.astimezone(EASTERN).date().isoformat()
    return accepted < cutoff and (filing["filed"] <= accepted_date or filing["filed"] < decision_date)


def fact_values(facts, tag, unit, accession, start, end):
    return {Decimal(str(row["val"])) for row in facts.get(tag, {}).get("units", {}).get(unit, [])
            if row["accn"] == accession and row.get("start") == start and row["end"] == end}


def corroborate(rows, facts, accession, start, end):
    def values(tag, unit="USD"):
        return fact_values(facts, tag, unit, accession, start, end)

    eps = values("EarningsPerShareBasic", "USD/shares") or values("EarningsPerShareBasicAndDiluted", "USD/shares")
    shares = values("WeightedAverageNumberOfSharesOutstandingBasic", "shares")
    anchors = {tag: values(tag) for tag in ("NetIncomeLoss", "NetIncomeLossAvailableToCommonStockholdersBasic",
                                           "NetIncomeLossAvailableToCommonStockholdersDiluted")}
    if len(eps) != 1 or len(shares) != 1 or min(shares) <= 0 or any(len(amounts) > 1 for amounts in anchors.values()):
        return None
    basic_eps, basic_shares = next(iter(eps)), next(iter(shares))
    basic = anchors["NetIncomeLossAvailableToCommonStockholdersBasic"]
    candidates = []
    for row in rows:
        scale = row["scale"]
        for multiplier in [scale] if scale else [1, 1_000, 1_000_000]:
            amount = row["amount"] * multiplier
            if amount != amount.to_integral_value() or (basic and amount not in basic):
                continue
            confirmed = [tag for tag, amounts in anchors.items() if amount in amounts]
            if (not scale and not confirmed) or (row.get("soleReportedNumerator") and "NetIncomeLoss" not in confirmed):
                continue
            if abs(amount / basic_shares - basic_eps) > Decimal("0.005"):
                continue
            candidates.append({**row, "amount": int(amount), "scale": multiplier, "filedBasicEps": str(basic_eps),
                               "filedBasicWeightedShares": int(basic_shares), "corroboratingAmountTags": confirmed})
    if len({row["amount"] for row in candidates}) != 1:
        return None
    return candidates[0]


def note_proof(notes, facts, accession, start, end, fiscal_end):
    note = next((item for item in notes if end[:4] in item["years"] and fiscal_end[:4] in item["years"]), None)
    if not note:
        return None
    tags = ("PreferredStockDividendsAndOtherAdjustments", "PreferredStockDividendsIncomeStatementImpact",
            "ParticipatingSecuritiesDistributedAndUndistributedEarnings", "UndistributedEarningsLossAllocatedToParticipatingSecuritiesBasic",
            "UndistributedEarningsAllocatedToParticipatingSecurities")
    if any(amount for tag in tags for amount in fact_values(facts, tag, "USD", accession, start, end)):
        return None
    income = fact_values(facts, "NetIncomeLoss", "USD", accession, start, end)
    if len(income) != 1:
        return None
    [amount] = income
    return corroborate([{"amount": amount, "scale": 1, "note": note}], facts, accession, start, end)


def run(args):
    dependency_sha = {}

    def load(name):
        data, dependency_sha[name] = receipt(name)
        return data

    baseline = load("bank-share-bridge-receipt")
    original = load("bank-fundamentals-freeze")
    observed = load("bank-fundamentals-observed")
    formation_notes = load("bank-earnings-notes-freeze")
    outcome_notes = load("bank-earnings-notes-observed")
    assert baseline["dependencySha256"]["originalFormation"] == observed["freezeSha256"] == dependency_sha["bank-fundamentals-freeze"]
    assert baseline["dependencySha256"]["originalOutcomes"] == dependency_sha["bank-fundamentals-observed"]
    assert formation_notes["formationReceiptSha256"] == outcome_notes["formationReceiptSha256"] == observed["freezeSha256"]
    assert outcome_notes["originalOutcomeSha256"] == dependency_sha["bank-fundamentals-observed"]
    assert outcome_notes["supplementalFormationSha256"] == dependency_sha["bank-earnings-notes-freeze"]
    replay_documents = json.loads(archived(json.loads(args.source_receipt.read_bytes())["documents"])) if args.source_receipt else {}
    raw_docs = {**replay_documents, **formation_notes["originalDocuments"], **outcome_notes["originalDocuments"]}
    source_rows = {
        "formation": {cohort["decisionAt"]: {key(row): row for row in cohort["rows"]}
                      for cohort in json.loads(archived(original["detail"]))},
        "target": {cohort["decisionAt"]: {key(row): row for row in cohort["cases"]}
                   for cohort in json.loads(archived(observed["detail"])) if cohort["horizon"] == 5},
    }
    old_parts = {side: {cohort["decisionAt"]: {key(row): {(part["accession"], part["start"], part["end"]): part["value"]
                                                       for part in row["recovered"]}
                                            for row in cohort["additions"]}
                         for cohort in json.loads(archived(ledger["detail"]))}
                 for side, ledger in (("formation", formation_notes), ("target", outcome_notes))}
    cohorts = json.loads(archived(baseline["detail"]))
    requests = defaultdict(set)
    sources = {}

    def parts(pair, decision, side):
        row = pair[side]
        if row["earnings"] is not None:
            return
        base = source_rows[side][decision].get(key(row))
        prior = old_parts[side][decision].get(key(row), {})
        for name, filing, start, end, quarters, collected in window(base, "filing" if side == "formation" else side):
            accession = filing["accession"]
            known = collected["value"] if collected else prior.get((accession, start, end))
            context = row["cik"], accession, start, end, quarters
            yield name, context, filing, known

    for cohort in cohorts:
        decision = cohort["decisionAt"]
        for pair in cohort["cases"]:
            if not pair_has_capital(pair):
                continue
            for side in source_rows:
                for _, context, filing, known in parts(pair, decision, side):
                    cik, accession, _, end, quarters = context
                    if not eligible(filing, decision, side) or not safe_source(cik, filing):
                        raise ValueError(f"Ineligible original filing {context}")
                    if known is None:
                        requests[accession].add((end, quarters))
                        entry = cik, filing["source"], filing["periodEnd"]
                        if sources.setdefault(accession, entry) != entry:
                            raise ValueError(f"Conflicting source for {accession}")

    if args.sources:
        for accession, (_, source, _) in sorted(sources.items()):
            if accession not in raw_docs and not (args.html_dir / (accession + ".html.gz")).exists():
                print(accession, source)
            if accession in EXHIBITS and not replay_documents.get(accession, {}).get("incorporatedExhibit") and not (
                args.html_dir / (accession + "-ex13.html.gz")
            ).exists():
                print(accession + "-ex13", source.rsplit("/", 1)[0] + "/" + EXHIBITS[accession])
        return

    documents, rows_by_context, notes_by_accession = {}, {}, {}
    for accession, periods in sorted(requests.items()):
        cik, source, fiscal_end = sources[accession]
        prior = raw_docs.get(accession)
        if prior:
            if prior["source"] != source or prior["cik"] != cik:
                raise ValueError(f"Archived filing provenance mismatch for {accession}")
            raw = archived(prior["compressedSha256"])
            if digest(raw) != prior["originalSha256"]:
                raise ValueError(f"Archived raw HTML mismatch for {accession}")
            ref = prior["compressedSha256"]
        else:
            path = args.html_dir / (accession + ".html.gz")
            if not path.exists():
                continue
            raw, ref = stage_html(path)
        rows = TABLES.candidates(raw, periods)
        notes = NOTES.find_note_evidence(raw)
        for row in rows:
            row["sourceDocument"] = source
        for note in notes:
            note["sourceDocument"] = source
        documents[accession] = {"cik": cik, "source": source, "compressedSha256": ref, "originalSha256": digest(raw),
                                "periodsWithLabeledRows": len({row["period"] for row in rows}), "qualifyingNotes": len(notes)}
        if accession in EXHIBITS:
            exhibit_path = args.html_dir / (accession + "-ex13.html.gz")
            prior_exhibit = replay_documents.get(accession, {}).get("incorporatedExhibit")
            if exhibit_path.exists() or prior_exhibit:
                blocks = " ".join(NOTES.visible_blocks(raw))
                if not re.search(r"consolidated financial statements.{0,400}(?:\bincorporated\b.{0,180}\bexhibit 13\b|"
                                 r"\bexhibit 13\b.{0,80}\bincorporated\b)", blocks, re.I):
                    raise ValueError(f"Incorporation language missing for {accession}")
                exhibit_source = source.rsplit("/", 1)[0] + "/" + EXHIBITS[accession]
                if prior_exhibit:
                    exhibit_ref = prior_exhibit["compressedSha256"]
                    exhibit = archived(exhibit_ref)
                    if digest(exhibit) != prior_exhibit["originalSha256"] or exhibit_source != prior_exhibit["source"]:
                        raise ValueError(f"Archived Exhibit 13 provenance mismatch for {accession}")
                else:
                    exhibit, exhibit_ref = stage_html(exhibit_path)
                exhibit_rows = TABLES.candidates(exhibit, periods, incorporated_annual_end=fiscal_end)
                exhibit_notes = NOTES.find_note_evidence(exhibit)
                for row in exhibit_rows:
                    row["sourceDocument"] = exhibit_source
                for note in exhibit_notes:
                    note["sourceDocument"] = exhibit_source
                rows.extend(exhibit_rows)
                notes.extend(exhibit_notes)
                documents[accession]["incorporatedExhibit"] = {
                    "source": exhibit_source, "compressedSha256": exhibit_ref, "originalSha256": digest(exhibit),
                    "periodsWithLabeledRows": len({row["period"] for row in exhibit_rows}), "qualifyingNotes": len(exhibit_notes),
                }
        notes_by_accession[accession] = notes
        for row in rows:
            rows_by_context.setdefault((accession, *row["period"]), []).append(row)

    @lru_cache(maxsize=16)
    def issuer_facts(cik):
        facts = original["sources"][cik]["facts.json.gz"]
        data = json.loads(archived(facts))
        if int(data["cik"]) != int(cik):
            raise ValueError(f"Wrong issuer in Company Facts for {cik}")
        return facts, data["facts"]["us-gaap"]

    @lru_cache(maxsize=None)
    def reconcile(cik, accession, start, end, quarters):
        rows = rows_by_context.get((accession, end, quarters))
        notes = notes_by_accession.get(accession)
        if not rows and not notes:
            return None
        facts_sha, facts = issuer_facts(cik)
        proof = (corroborate(rows, facts, accession, start, end) if rows else
                 note_proof(notes, facts, accession, start, end, sources[accession][2]))
        return {"accession": accession, "start": start, "end": end, "quarters": quarters,
                "companyFactsSha256": facts_sha, "basis": "filed-common-earnings-table" if rows else "filed-parent-basic-numerator-note",
                **proof} if proof else None

    formations, details = [], []
    for cohort in cohorts:
        decision = cohort["decisionAt"]
        counts = defaultdict(int)
        changes = []
        for pair in cohort["cases"]:
            if not pair_has_capital(pair):
                continue
            counts["bookAndSharePairs"] += 1
            linked = pair["relationship"]["bothEndpointBankLinks"]
            incomes = {}
            added = {}
            for side in source_rows:
                incomes[side] = pair[side]["earnings"]
                if incomes[side] is not None:
                    continue
                amounts, evidence = {}, {}
                windows = list(parts(pair, decision, side))
                for name, context, filing, known in windows:
                    if known is not None:
                        amounts[name] = known
                    elif proof := reconcile(*context):
                        amounts[name] = proof["amount"]
                        evidence[name] = {**proof, "filing": filing}
                if {"current", "comparative", "annual"} == amounts.keys():
                    incomes[side] = amounts["annual"] + amounts["current"] - amounts["comparative"]
                elif len(windows) == 1 and windows[0][1][-1] == 4 and "current" in amounts:
                    incomes[side] = amounts["current"]
                if evidence:
                    added[side] = {"components": amounts, "evidence": evidence, "earnings": incomes[side]}
            if all(pair[side]["earnings"] is not None for side in source_rows) and linked:
                counts["previousLinkedPairs"] += 1
            if all(amount is not None for amount in incomes.values()) and linked:
                counts["linkedPairs"] += 1
            if added:
                changes.append({"cik": pair["formation"]["cik"], "key": pair["formation"]["key"], "ticker": pair["ticker"],
                                "relationship": pair["relationship"], "additions": added, "earnings": incomes})
        dates = {field: cohort[field] for field in ("decisionAt", "formationPeriod", "targetPeriod")}
        formations.append({**dates, **{field: counts[field] for field in ("bookAndSharePairs", "previousLinkedPairs", "linkedPairs")}})
        details.append({**dates, "cases": changes})

    result = {"schemaVersion": 1, "mode": "bank-basic-common-earnings-bridge",
              "scope": "Book and shares at both endpoints in the eight frozen KRE cohorts",
              "policy": "Original GAAP table with an explicitly labeled common earnings numerator in the exact dated column, "
                        "corroborated by same-accession basic EPS and weighted-average shares. A scale absent from the table "
                        "requires an exact earnings amount filed for that same period. A filed basic EPS numerator note requires "
                        "an exact tagged parent income amount and no contradictory tagged allocation. A registered same-accession annual "
                        "exhibit is eligible where the primary document incorporates its consolidated statements. Preserve earlier admitted components.",
              "dependencySha256": dependency_sha, "sourceCodeSha256": {"bridge": digest(Path(__file__).read_bytes()),
              "tableParser": digest(PARSER.read_bytes()), "noteParser": digest(NOTES_PARSER.read_bytes())}, "sourceAccessionsRequested": len(requests),
              "sourceAccessionsRead": len(documents), "sourceAccessionsWithDatedRows": len({row[0] for row in rows_by_context}),
              "documents": store(documents), "detail": store(details), "formations": formations}
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--sources", action="store_true", help="List missing SEC original filing URLs")
    mode.add_argument("--output", type=Path, help="New receipt path")
    parser.add_argument("--html-dir", type=Path, default=Path(".valuation-backtest/bank-roster/eps-sources"))
    parser.add_argument("--source-receipt", type=Path, help="Reuse the hashed original filing objects from a prior bridge receipt")
    run(parser.parse_args())
