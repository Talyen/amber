"""Reconcile terminal share classes and cash records for the frozen June 2020 pilot."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET

CASH = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-cash-control-wealth.py"))
ORDINARY, EVENTS, PILOT, SHARED, checked, checksum, archive, read_archive, quoted = (
    CASH[k] for k in ("ORDINARY", "EVENTS", "PILOT", "SHARED", "checked", "checksum", "archive", "read_archive", "quoted")
)


def fund_bytes(raw, fund, spec):
    if "terminalFund" not in spec:
        return fund
    record = spec["terminalFund"]
    content = raw[record["file"]]
    root = ET.fromstring(content)
    if (root.findtext(".//{*}regCik"), root.findtext(".//{*}seriesName")) != (record["cik"], record["series"]):
        raise ValueError(f"Wrong terminal fund in {record['file']}")
    return content


def verify_no_payouts(raw, ticker, spec, sources, first, end):
    prefix = ticker.lower()
    payments, _, cross = ORDINARY["REGULAR"]["source_tables"](raw, ticker, {})
    if any(first < day <= end for day in payments.keys() | cross.keys()):
        raise ValueError(f"A cash source records an in-window dividend for {ticker}")
    if file := spec.get("exchangeCalendar"):
        rows = ORDINARY["exchange_calendar"](raw, sources, file, ticker) or []
        for row in rows:
            day = datetime.strptime(row["exOrEffDate"], "%m/%d/%Y").date().isoformat()
            if first < day <= end:
                raise ValueError(f"The exchange records an in-window dividend for {ticker}")
    for proof in spec["cashProof"]:
        ORDINARY["verify_terms"](raw, proof)
    return [name for name in (f"{prefix}-batch-digrin.htm", f"{prefix}-batch-crosscheck.htm",
                              spec.get("exchangeCalendar")) if name in raw]


def no_dividend_path(ticker, spec, raw, sources, original, fund, rows, anchors, dates):
    first, entry, forecast, end = dates
    sid, market = spec["securityId"], spec.get("marketTicker", ticker)
    row, anchor = rows[sid], anchors[sid]
    if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (
            ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
        raise ValueError(f"Wrong starting identity for {ticker}")
    if any(r["act_symbol"] in (ticker, market) for kind in ("splits", "dividends") for r in original[kind]):
        raise ValueError(f"The original archive records a shareholder action for {ticker}")
    calendars = verify_no_payouts(raw, market, spec, sources, first, end)
    fill, decision, archived = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    if "history" in spec:
        file = spec["history"]
        prices = CASH["price_series"](raw, spec, sources)
    else:
        file = f"{market.lower()}-batch-hist.json"
        prices = ORDINARY["TRACK"]["nasdaq_closes"](raw[file], market)
        if (min(prices), max(prices), len(prices)) != ("2020-11-27", end, 1152):
            raise ValueError(f"Wrong Nasdaq coverage for {market}")
    overlap = {day: close for (_, day), close in archived.items() if day in prices}
    if set(overlap) != set(spec["archiveOverlap"]) or any(prices[day] != close for day, close in overlap.items()):
        raise ValueError(f"Historical price basis differs for {ticker}")

    actions = []
    end_sid = sid
    if change := spec.get("successor"):
        ORDINARY["verify_terms"](raw, change)
        end_sid = change["securityId"]
        session = change["session"]
        if (not entry < session < forecast or session not in prices or end_sid == sid or market == ticker
                or end_sid.removeprefix("ISIN:")[2:-1] not in "".join(change["patterns"])):
            raise ValueError(f"Invalid continuing share-class change for {ticker}")
        actions.append({"type": "exit", "session": session, "securityId": sid,
                        "source": sources[change["file"]]["source"],
                        "successor": {"securityId": end_sid, "sharesPerOld": 1}})
        cross_file = spec["terminalPrices"]
        location = urlsplit(sources[cross_file]["source"])
        if (location.scheme, location.hostname, location.path) != (
                "https", "chartexchange.com", f"/symbol/nyse-{market.lower()}/historical/"):
            raise ValueError(f"Wrong independent price source for {market}")
        independent = CASH["RANKED"]["PRIOR"]["REPLAY"]["archived_closes"](raw[cross_file])
        if any(prices[day] != independent[day] for day in (forecast, end)):
            raise ValueError(f"Independent terminal close differs for {market}")
    elif not {forecast, end} <= overlap.keys():
        raise ValueError(f"The original archive lacks terminal prices for {ticker}")

    isin = end_sid.removeprefix("ISIN:")
    if identity := spec.get("terminal13F"):
        mark = EVENTS["CONTINUING"]["terminal_13f"](raw, isin[2:-1], identity, forecast)
    else:
        mark = SHARED["terminal_nport"](fund_bytes(raw, fund, spec), forecast, {isin})[isin]
    if abs(mark - prices[forecast]) > Decimal(".01"):
        raise ValueError(f"Dated terminal class or close differs for {market}")

    def path(start, day):
        return {"status": "filled", "entry": start, "actions": actions,
                "endQuotes": {end_sid: quoted(day, prices[day], sources[file]["source"])}}

    row.update({"reason": None, "terminalClassCorroborated": True, "fromDecision": path(decision, forecast),
                "fromExecution": path(fill, end)})
    return {"securityId": sid, "marketTicker": market, "terminalSecurityId": end_sid,
            "terminalFund": spec.get("terminalFund", {}).get("file"), "terminal13F": spec.get("terminal13F"),
            "crossCheckedCloses": sorted(overlap), "successorSession": actions[0]["session"] if actions else None,
            "cashDistributions": 0, "cashCalendars": calendars, "cashFilings": [p["file"] for p in spec["cashProof"]]}


def verify_changes(report, previous, positions):
    before = {row["securityId"]: row for row in previous["rows"]}
    after = {row["securityId"]: row for row in report["rows"]}
    admitted = {position["securityId"] for position in positions.values()}
    if before.keys() != after.keys() or {sid for sid in after if before[sid] != after[sid]} != admitted:
        raise ValueError("A holding outside the registration changed")
    for key, strategy in report["strategies"].items():
        old = previous["strategies"][key]
        if key != "eligible-equal-weight" and strategy != old:
            raise ValueError(f"The frozen ranked strategy {key} changed")
        for field in ("intended", "benchmarkGrowth", "benchmarkCoverageWeight"):
            if strategy[field] != old[field]:
                raise ValueError(f"A frozen strategy or benchmark changed for {key}")
    for position in positions.values():
        row = after[position["securityId"]]
        if any(row[k]["status"] != "observed" for k in ("fromDecision", "fromExecution")):
            raise ValueError(f"Missing admitted wealth for {position['securityId']}")
        position["executionNetGrowth"] = row["fromExecution"]["net"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "terminal-continuity-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "cash-control-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Terminal continuity supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "splits", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), policy["decisionQuote"]["revision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    xml, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(xml, evidence["terminalHoldingsSha256"])
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {}
    grouped = defaultdict(dict)
    for ticker, spec in plan["positions"].items():
        for proof in spec.get("continuingHoldingProof", []):
            ORDINARY["verify_terms"](raw, proof)
        file = spec.get("terminalFund", {}).get("file")
        if file:
            # The substitute fund supplies the dated long-equity class and the June close.
            isin = spec["securityId"].removeprefix("ISIN:")
            SHARED["terminal_nport"](fund_bytes(raw, fund, spec), dates[2], {isin})
            rows[spec["securityId"]]["terminalClassCorroborated"] = True
        grouped[file][ticker] = spec
    for specs in grouped.values():
        marks = fund_bytes(raw, fund, next(iter(specs.values())))
        verified = ORDINARY["add_paths"]({**plan, "positions": specs}, raw, original, marks, evidence, anchors, dates)
        for ticker, trace in verified.items():
            trace["terminalFund"] = specs[ticker].get("terminalFund", {}).get("file")
            trace["continuingHoldingFilings"] = [p["file"] for p in specs[ticker].get("continuingHoldingProof", [])]
        positions.update(verified)
    for ticker, spec in plan["noCashPositions"].items():
        positions[ticker] = no_dividend_path(ticker, spec, raw, plan["sources"], original, fund, rows, anchors, dates)

    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["terminalContinuitySupplement"] = provenance
    encoded = (json.dumps(evidence, separators=(",", ":")) + "\n").encode()
    with args.evidence.open("xb") as output:
        output.write(encoded)
    script = """
      import { scoreFrozenPilot } from "./scripts/valuation-research-outcomes.ts";
      const [pilot, evidence] = process.argv.slice(1);
      process.stdout.write(JSON.stringify(scoreFrozenPilot(pilot + "/decision-v2",
        pilot + "/registration.json", pilot + "/policy.json", evidence)));
    """
    score = subprocess.check_output(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
                                     "--input-type=module", "-e", script, str(PILOT), str(args.evidence)])
    report = json.loads(score)
    verify_changes(report, read_archive(prior["archives"]["score"]), positions)
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"],
               "supplement": provenance, "coverage": report["coverage"], "positions": positions, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
