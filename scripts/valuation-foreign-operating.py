"""Select the most recent verifiable consolidated statement for a foreign listing."""
from datetime import date, datetime
from pathlib import Path
import runpy
import hashlib

HERE = Path(__file__).resolve().parent
STRUCTURED = runpy.run_path(str(HERE / "valuation-foreign-statements.py"))
EXHIBITS = runpy.run_path(str(HERE / "valuation-interim-exhibits.py"))
TABLES = runpy.run_path(str(HERE / "valuation-foreign-exhibit-tables.py"))
COMPARATIVE = runpy.run_path(str(HERE / "valuation-foreign-comparative-tables.py"))
TWD = runpy.run_path(str(HERE / "valuation-twd-quarter.py"))
INCOME = runpy.run_path(str(HERE / "valuation-interim-income.py"))
BASIS = runpy.run_path(str(HERE / "valuation-foreign-basis.py"))


def foreign_inputs(packet, manifest, row, catalog, facts, cutoff_at, formation):
    structured = STRUCTURED["foreign_statement"](packet, manifest, row, catalog, facts, cutoff_at, formation)
    candidates = [structured] if structured else []
    latest_report = ""
    for filing, docs in EXHIBITS["exhibits"](packet, manifest, row, cutoff_at, formation, catalog=catalog):
        if structured and datetime.fromisoformat(filing["acceptedAt"].replace("Z", "+00:00")) <= datetime.fromisoformat(structured["filing"]["acceptedAt"]):
            continue
        statement = COMPARATIVE["foreign_comparative_exhibit"](filing, docs, formation)
        statement = statement or INCOME["reported_quarter"](filing, docs, formation, catalog)
        statement = statement or TABLES["foreign_exhibit"](filing, docs, formation)
        statement = statement or TABLES["foreign_multicurrency_exhibit"](filing, docs, formation)
        statement = statement or TWD["twd_quarter"](filing, docs, formation)
        recent = catalog["filings"]["recent"]
        position = recent["accessionNumber"].index(filing["accession"])
        if EXHIBITS["REPORT"].search(filing["document"] + " " + recent["primaryDocDescription"][position]):
            latest_report = max(latest_report, filing["filed"])
        if statement:
            receipt = manifest["files"][f"interim/{filing['accession']}.txt.gz"]
            filename = statement["source"]["document"]
            statement["source"].update({"documentUrl": receipt["url"].rsplit("/", 1)[0] + "/" + filename,
                                        "documentSha256": hashlib.sha256(docs[filename]).hexdigest(),
                                        "captureSha256": receipt["sha256"]})
            candidates.append(statement)
    if not candidates:
        return None, "foreign-periodic-basis-unsupported"
    statement = max(candidates, key=lambda s: (s["filing"]["periodEnd"], s["filing"]["acceptedAt"]))
    filing = statement["filing"]
    recent = catalog["filings"]["recent"]
    amended = any(form == filing["form"] + "/A" and end in (filing["periodEnd"], filing["filed"])
                  and filed <= formation and accepted and datetime.fromisoformat(accepted.replace("Z", "+00:00")) < cutoff_at
                  for form, end, filed, accepted in zip(recent["form"], recent["reportDate"], recent["filingDate"], recent["acceptanceDateTime"], strict=True))
    if amended or filing["filed"] < latest_report or not 0 <= (date.fromisoformat(formation) - date.fromisoformat(filing["periodEnd"])).days <= 125:
        return None, "foreign-periodic-basis-unsupported"
    normalized = BASIS["normalize_foreign_basis"](packet, manifest, row, catalog, statement, formation)
    if normalized is None:
        return None, "foreign-listed-share-or-currency-unverified"
    return {**normalized, "filing": filing, "evidence": {"statement": statement["source"],
            "reportingCurrency": statement["currency"], **normalized["source"]}}, None
