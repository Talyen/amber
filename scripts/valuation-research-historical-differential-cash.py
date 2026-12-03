"""Reconcile the cash-paying holdings that can change the frozen industry-matched comparisons."""

import argparse
from collections import Counter
from datetime import datetime
from decimal import Decimal
from hashlib import sha256
from html import escape
import json
from math import fsum, isclose
from pathlib import Path
import re
import runpy


HERE = Path(__file__).parent
CHART = runpy.run_path(str(HERE / "valuation-research-historical-chart.py"))
NASDAQ = CHART["NASDAQ"]
FILINGS = runpy.run_path(str(HERE / "valuation-research-public-dividend-filings.py"))
NO_CASH = runpy.run_path(str(HERE / "valuation-research-historical-no-cash-filings.py"))
DIVIDENDS = runpy.run_path(str(HERE / "valuation-research-pilot-dividends.py"))
SEC = "https://data.sec.gov"
CW_HISTORY = "https://curtisswright.com/investor-relations/stock-information/dividend-history"
EPAC_ANNUAL = "https://www.sec.gov/Archives/edgar/data/6955/000000695524000046/epac-20240831.htm"


def checked(path, expected):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != expected:
        raise ValueError(f"The original research archive changed: {path.name}")
    return json.loads(raw)


def weights(formation, sizes):
    portfolios = formation["portfolios"]
    result = {}
    for size in sizes:
        prefix = f"neutral-{size}"
        cash = {row["securityId"]: row["weight"] for row in portfolios[f"{prefix}-normalized-cash-yield"]["intended"]}
        for name in ("fair-value-gap", "shareholder-irr"):
            model = {row["securityId"]: row["weight"] for row in portfolios[f"{prefix}-{name}"]["intended"]}
            diffs = {sid: cash.get(sid, 0) - model.get(sid, 0) for sid in sorted(cash.keys() | model.keys())}
            result[f"{prefix}-normalized-cash-yield-versus-{prefix}-{name}"] = {sid: diff for sid, diff in diffs.items() if diff}
    return result


def issuer_rows(reader, ticker, issuer, first, last, cash):
    raw = reader.read(f"companyfacts-{issuer}", f"{SEC}/api/xbrl/companyfacts/CIK{issuer}.json")
    confirmed = DIVIDENDS["issuer_periods"](raw, issuer, cash, first, last) if raw else {}
    if cash.keys() == confirmed.keys():
        return confirmed
    if ticker == "CW":
        table = reader.read("issuer-history-CW", CW_HISTORY)
        if table is None:
            return confirmed
        entries = {}
        for match in re.finditer(rb"(\d\d/\d\d/\d{4})\s+(\d\d/\d\d/\d{4})\s+(\d\d/\d\d/\d{4})\s+(\d\d/\d\d/\d{4})\s+\$(\d+\.\d+)",
                                 b" ".join(re.sub(rb"<[^>]+>", b" ", table).replace(b"&nbsp;", b" ").split())):
            ex_date = datetime.strptime(match[2].decode(), "%m/%d/%Y").date().isoformat()
            if first < ex_date <= last:
                entries.setdefault(ex_date, set()).add(Decimal(match[5].decode()))
        if entries == {day: {amount} for day, amount in cash.items()}:
            return {day: {"source": CW_HISTORY} for day in entries}
    if ticker == "EPAC" and cash.keys() - confirmed.keys() == {"2024-10-07"}:
        report = reader.read("issuer-filing-EPAC", EPAC_ANNUAL)
        event = {"amount": str(cash["2024-10-07"]), "date": "2024-10-07"}
        if report:
            parser = FILINGS["Paragraphs"]()
            parser.feed(report.decode("utf-8"))
            parser.close()
            parser.flush()
            sentences = [sentence for block in parser.paragraphs if "October 7, 2024" in block
                         for sentence in re.split(r"(?<=[.!?])\s+(?=[A-Z])", block)]
            html = "".join(f"<p>{escape(sentence)}</p>" for sentence in sentences).encode()
            if any(match["commonClassMentioned"] for match in FILINGS["match_disclosure"](html, event)):
                confirmed["2024-10-07"] = {"source": EPAC_ANNUAL}
    return confirmed


def action_review(reader, issuer, first, last):
    raw = reader.read(f"submissions-{issuer}", f"{SEC}/submissions/CIK{issuer}.json")
    if raw is None:
        return False
    data = json.loads(raw)
    if str(data["cik"]).zfill(10) != issuer:
        return False
    index = data["filings"]
    if any(shard["filingTo"] >= first and shard["filingFrom"] <= last for shard in index["files"]):
        return False
    return not any(first <= row["filingDate"] <= last and row["form"] in ("8-K", "8-K/A") and
                   NO_CASH["STOCK_ACTION_ITEMS"].intersection(re.split(r"\s*,\s*", row["items"] or ""))
                   for row in NO_CASH["report_rows"](index["recent"]))


def run(archive, collect, evidence_output):
    study, registration, registry, positions, charts = NASDAQ["read_study"](archive)
    window = registry["window"]
    first, mark, last = (window[key] for key in ("first", "terminalMark", "last"))
    group_weights = weights(checked(study / "formation.json", registry["formationSha256"]), registry["sizes"])
    prioritized = set().union(*group_weights.values())
    def receipt(suffix):
        path = NASDAQ["RESEARCH"] / (NASDAQ["STUDY"] + suffix + ".json")
        return json.loads(path.read_bytes())

    prior_receipt = receipt("-continuing-coverage")
    chart_receipt = receipt("-chart-coverage")
    chart_no_cash = receipt("-chart-no-cash")
    old_rows = checked(study / "continuing-position-evidence.json", prior_receipt["sourceSha256"]["privatePositionEvidence"])["rows"]
    new_rows = checked(study / "chart-no-cash-evidence.json", chart_no_cash["evidenceSha256"])["rows"]
    observed = {row["securityId"] for row in old_rows + new_rows if row["status"] == "corroborated-no-cash-continuation"}
    dispositions = {row["securityId"]: row["status"] for row in positions if row["securityId"] in prioritized - observed}
    sources = study / "differential-cash"
    sources.mkdir(exist_ok=True)
    reader = FILINGS["Sources"](sources, "collect" if collect else "replay")
    chart_pins, scored = [], []
    for row, request in zip(charts, CHART["requests"](charts, first, last)):
        sid = row["securityId"]
        pin, raw = NASDAQ["read_record"](study / "public-chart-continuing", *request)
        chart_pins.append(pin)
        if sid not in dispositions:
            continue
        chart = json.loads(raw) if raw else None
        match = CHART["screen"](row, chart, first, mark, last) if chart else None
        if not match:
            dispositions[sid] = "chart-unavailable"
        elif not (match["entryMatches"] and match["exitAndTerminalMatch"]):
            dispositions[sid] = "different-chart-endpoint"
        elif match["chartReportsSplit"]:
            dispositions[sid] = "split-share-basis-review"
        elif not row["cashLeads"]:
            dispositions[sid] = "needs-issuer-no-cash-or-action-review"
        elif not match["cashInventoryMatches"]:
            dispositions[sid] = "cash-inventory-disagreement"
        elif not match["allCashClosesMatch"]:
            dispositions[sid] = "reinvestment-close-unverified"
        else:
            ticker, issuer = row["ticker"], row["issuerId"]
            cash = {event["ex_date"]: Decimal(event["amount"]) for event in row["cashLeads"]}
            confirmed = issuer_rows(reader, ticker, issuer, first, last, cash)
            noncash = {key for key, events in chart["chart"]["result"][0].get("events", {}).items() if key != "dividends" and events}
            if cash.keys() != confirmed.keys():
                dispositions[sid] = "issuer-cash-coverage-incomplete"
            elif noncash or not action_review(reader, issuer, first, last):
                dispositions[sid] = "issuer-stock-action-review"
            else:
                dispositions[sid] = "cash-path-corroborated"
                scored.append({"securityId": sid, "ticker": ticker, "issuerId": issuer, "size": row["size"],
                               "chartSourceSha256": pin["sha256"], "entryClose": float(row["closes"][first]),
                               "exitClose": float(row["closes"][last]), "dividends": [
                                   {"date": event["ex_date"], "amount": float(event["amount"]),
                                    "nominalClose": float(event["close"]), "issuerEvidence": confirmed[event["ex_date"]]}
                                   for event in sorted(row["cashLeads"], key=lambda event: event["ex_date"])]})
    inventory = sha256(json.dumps(chart_pins, sort_keys=True).encode()).hexdigest()
    if inventory != chart_receipt["sourceInventorySha256"] or registration != chart_receipt["registrationSha256"]:
        raise ValueError("The chart source inventory differs from its original receipt")
    previous = receipt("-chart-partial-replay")
    grouped = {}
    for name, differences in group_weights.items():
        buckets = {status: {"securities": len(group), "cashYieldWeight": fsum(w for w in group if w > 0),
                            "referenceWeight": fsum(-w for w in group if w < 0)}
                   for status in sorted(set(dispositions.values()))
                   if (group := [weight for sid, weight in differences.items() if dispositions.get(sid) == status])}
        prior = previous["comparisons"][name]
        if not (isclose(fsum(bucket["cashYieldWeight"] for bucket in buckets.values()), prior["unboundedCandidateWeight"])
                and isclose(fsum(bucket["referenceWeight"] for bucket in buckets.values()), prior["unboundedReferenceWeight"])):
            raise ValueError(f"Differential weights disagree with the previous payoff replay for {name}")
        grouped[name] = buckets
    pins = {"schemaVersion": 1, "formationSha256": registry["formationSha256"], "registrationSha256": registration,
            "window": window, "chartSourceInventorySha256": inventory}
    evidence = (json.dumps({**pins, "sourcePins": reader.receipts, "rows": scored}, indent=2, sort_keys=True) + "\n").encode()
    if evidence_output is not None:
        with evidence_output.open("xb") as stream:
            stream.write(evidence)
    return {**pins, "evidenceSha256": sha256(evidence).hexdigest(), "dispositions": dict(sorted(Counter(dispositions.values()).items())),
            "matchedPayoffsBySize": dict(sorted(Counter(row["size"] for row in scored).items())),
            "dividendsVerified": sum(len(row["dividends"]) for row in scored), "comparisons": grouped}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--collect", action="store_true")
    parser.add_argument("--evidence-output", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.archive, args.collect, args.evidence_output), indent=2, sort_keys=True))
