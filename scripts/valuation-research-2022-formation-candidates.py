"""Build a June 2022 formation-only candidate queue from dated public fund filings."""

import argparse
from decimal import Decimal
import gzip
import hashlib
import json
from pathlib import Path
import re
import runpy
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[1]
SEC = "https://www.sec.gov/Archives/edgar/data/"
SOURCES = {
    "march": ("spy-2022-03-31.xml", "b0d180201db9db9c37403e6d27d24739106e9c2272714ffff50e9649a7f4536e",
              SEC + "884394/000175272422127611/primary_doc.xml"),
    "spy": ("spy-2022-06-30.xml", "5c2affa10d9818d06619f1e7be770b8ceb9b991df26446bea8e829659d03ade4",
            SEC + "884394/000175272422196968/primary_doc.xml"),
    "ivv": ("ivv-2022-06-30.xml", "aef1dfc3287356459f79a9331ea15d473b8cf2a5add863098fcf22ed51912294",
            SEC + "1100663/000175272422193652/primary_doc.xml"),
}
PRIOR_FORECAST = "2ccb623fa7fdee45c200d8afdae1a2dd60b0d168d9a4b03b56f1322613199e54"


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def checked(path, digest):
    data = path.read_bytes()
    if sha256(data) != digest:
        raise ValueError(f"Formation archive changed: {path.name}")
    return data


def summarize(rows):
    return {
        "candidates": len(rows),
        "marchFundWeightPct": str(sum((Decimal(row["marchFundWeightPct"]) for row in rows), Decimal(0))),
        "juneSpyMark": sum(row["juneSpyMark"] is not None for row in rows),
        "juneIvvMark": sum(row["juneIvvMark"] is not None for row in rows),
        "juneBothAgree": sum(row["juneMarksAgree"] for row in rows),
        "inJune2020SpyFormation": sum(row["inJune2020SpyFormation"] for row in rows),
        "inJune2020ProfitablePilot": sum(row["inJune2020ProfitablePilot"] for row in rows),
    }


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    for argument in ("fund_sources", "prior_formation", "prior_forecast", "output"):
        cli.add_argument(argument, type=Path)
    args = cli.parse_args()
    archives = {}
    for key, (name, digest, _) in SOURCES.items():
        archives[key] = args.fund_sources / name
        checked(archives[key], digest)

    fund_marks = runpy.run_path(str(ROOT / "scripts/valuation-research-cta-price-screen.py"))["fund_marks"]
    march = fund_marks(archives["march"], "2022-03-31")
    spy = fund_marks(archives["spy"], "2022-06-30")
    ivv = fund_marks(archives["ivv"], "2022-06-30", "0001100663")
    if ElementTree.parse(archives["ivv"]).findtext(".//{*}seriesId") != "S000004310":
        raise ValueError("Unexpected IVV series")

    registry = json.loads((ROOT / "research/valuation/operating-size-horizons-2020q2-freeze.json").read_bytes())
    manifest_digest = registry["formations"]["SPY"]["manifestSha256"]
    manifest = json.loads(checked(args.prior_formation / "manifest.json", manifest_digest))
    if manifest["decisionAt"][:10] != "2020-06-30":
        raise ValueError("Unexpected prior formation date")
    decision_digest = manifest["artifacts"]["decisions.jsonl"]
    decision_rows = checked(args.prior_formation / "decisions.jsonl", decision_digest)
    prior_ids = {json.loads(line)["securityId"] for line in decision_rows.splitlines()}
    forecast = args.prior_forecast.read_bytes()
    if forecast.startswith(b"\x1f\x8b"):
        forecast = gzip.decompress(forecast)
    if sha256(forecast) != PRIOR_FORECAST:
        raise ValueError("Unexpected prior profitable pilot forecast")
    prior_profit = {row["securityId"] for row in json.loads(forecast)["roster"]}

    rows = []
    seen = set()
    for security in ElementTree.parse(archives["march"]).findall(".//{*}invstOrSec"):
        identity = security.find("{*}identifiers/{*}isin")
        if identity is None:
            continue
        isin = identity.get("value", "")
        security_id = "ISIN:" + isin
        if not re.fullmatch(r"US[A-Z0-9]{9}[0-9]", isin) or security_id not in march:
            continue
        title = security.findtext("{*}title") or ""
        if re.search(r"\b(preferred|warrants?|depositary|deposito?ry|adr)\b", title, re.I):
            continue
        held = Decimal(security.findtext("{*}valUSD"))
        weight = Decimal(security.findtext("{*}pctVal"))
        if security_id in seen or held <= 0 or weight <= 0:
            raise ValueError(f"Invalid or duplicate original fund position: {security_id}")
        seen.add(security_id)
        spy_mark, ivv_mark = spy.get(security_id), ivv.get(security_id)
        rows.append({"securityId": security_id, "title": title, "marchFundValueUsd": str(held),
                     "marchFundWeightPct": str(weight), "marchNominalMark": str(march[security_id]),
                     "juneSpyMark": str(spy_mark) if spy_mark is not None else None,
                     "juneIvvMark": str(ivv_mark) if ivv_mark is not None else None,
                     "juneMarksAgree": spy_mark is not None and ivv_mark is not None and spy_mark == ivv_mark,
                     "inJune2020SpyFormation": security_id in prior_ids, "inJune2020ProfitablePilot": security_id in prior_profit})

    rows.sort(key=lambda row: (-Decimal(row["marchFundValueUsd"]), row["securityId"]))
    result = {
        "schemaVersion": 1,
        "scope": "formation-only-candidate-list-no-issuer-financials-or-terminal-outcomes",
        "formation": "2022-06-30",
        "rosterSource": "2022-03-31 SPY holding report published 2022-05-27 before formation; sorted by fund position value",
        "classification": "Candidate US ISIN classes, long USD shares, equity asset category and observable fair-value level; common-stock status requires issuer/security classification.",
        "sourceUse": "June 2022 fund filings were public after formation and are used only to corroborate historical same-class marks, not to select the March candidate list.",
        "sources": {key: {"url": url, "sha256": digest, "filename": name} for key, (name, digest, url) in SOURCES.items()},
        "priorFormation": {"manifestSha256": manifest_digest, "decisionsSha256": decision_digest,
                           "largeProfitablePilotSha256": PRIOR_FORECAST},
        "summary": {"all": summarize(rows), "top100": summarize(rows[:100])},
        "rows": rows,
    }
    raw = (json.dumps(result, sort_keys=True, indent=2) + "\n").encode()
    with args.output.open("xb") as output:
        output.write(raw)
    print(json.dumps({"sha256": sha256(raw), "summary": result["summary"]}))


if __name__ == "__main__":
    main()
