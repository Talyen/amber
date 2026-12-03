"""Reconcile the original pilot positions that traded through both exit sessions."""

import argparse
from datetime import datetime, timezone
from decimal import Decimal
import gzip
import json
from pathlib import Path
import re
import runpy
import subprocess
import xml.etree.ElementTree as ET

HELPERS = Path(__file__).with_name("valuation-research-pilot-actions.py")
SHARED = runpy.run_path(HELPERS)
PILOT, STORE = SHARED["PILOT"], SHARED["STORE"]
checked, checksum = SHARED["checked"], SHARED["checksum"]
CENT = Decimal("0.01")


def continuing_closes(raw, ticker, exchange, first, last):
    chart = json.loads(raw)["chart"]
    result, = chart["result"]
    meta = result["meta"]
    if (meta["symbol"], meta["currency"], meta["exchangeName"], meta["dataGranularity"],
            meta["exchangeTimezoneName"]) != (ticker, "USD", exchange, "1d", "America/New_York"):
        raise ValueError(f"Unexpected market series identity for {ticker}")
    if chart["error"] is not None or any(result.get("events", {}).values()):
        raise ValueError(f"Unreconciled secondary market action for {ticker}")
    timestamps = result["timestamp"]
    quote, = result["indicators"]["quote"]
    adjusted, = result["indicators"]["adjclose"]
    series = [timestamps, quote["close"], adjusted["adjclose"], quote["volume"]]
    if len({len(values) for values in series}) != 1 or not timestamps:
        raise ValueError(f"Unaligned market series for {ticker}")
    closes = {}
    for timestamp, unadjusted, adjusted_close, volume in zip(*series):
        day = datetime.fromtimestamp(timestamp, timezone.utc).date().isoformat()
        if not first <= day <= last:
            continue
        if day in closes or not unadjusted or unadjusted <= 0 or not adjusted_close or not volume or volume <= 0:
            raise ValueError(f"Invalid daily quote at {ticker} {day}")
        price = Decimal(str(unadjusted)).quantize(CENT)
        if abs(Decimal(str(adjusted_close)) - Decimal(str(unadjusted))) > Decimal("0.001"):
            raise ValueError(f"Shareholder action adjustment at {ticker} {day}")
        closes[day] = price
    if list(closes) != sorted(closes) or min(closes) != first or max(closes) != last:
        raise ValueError(f"Incomplete secondary market window for {ticker}")
    return closes


def terminal_13f(raw, cusip, identity, session):
    cover = ET.fromstring(raw["state-street-2025q2-cover.xml"])
    if (cover.findtext(".//{*}cik"), cover.findtext(".//{*}periodOfReport")) != (
            "0000093751", datetime.fromisoformat(session).strftime("%m-%d-%Y")):
        raise ValueError("Unexpected 13F reporting identity or period")
    table = ET.fromstring(raw["state-street-2025q2-holdings.xml"])
    row, = [row for row in table.findall(".//{*}infoTable") if row.findtext("{*}cusip") == cusip]
    if (row.findtext("{*}nameOfIssuer"), row.findtext("{*}titleOfClass"), row.findtext(".//{*}sshPrnamtType"),
            row.findtext("{*}putCall")) != (identity["issuerName"], identity["class"], "SH", None):
        raise ValueError(f"Unexpected 13F security class for {cusip}")
    shares, value = int(row.findtext(".//{*}sshPrnamt")), int(row.findtext("{*}value"))
    if shares <= 0 or value <= 0:
        raise ValueError(f"Invalid 13F holding for {cusip}")
    return Decimal(value) / shares


def reconcile(sources, market):
    registration = (PILOT / "continuing-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    raw, refs = SHARED["original_bytes"](sources, plan["sources"])
    base = plan["baseEvidence"]
    previous = json.loads(checked(PILOT / "corporate-action-supplement-receipt.json", plan["baseReceiptSha256"]))
    if plan["schemaVersion"] != 1 or previous["archives"]["evidence"] != base:
        raise ValueError("The supplement does not match the original replay receipt")
    decoded = gzip.decompress(checked(STORE / base["objectSha256"], base["objectSha256"]))
    if checksum(decoded) != base["rawSha256"]:
        raise ValueError("The prior shareholder wealth evidence changed")
    evidence = json.loads(decoded)
    decision_dir = PILOT / "decision-v2"
    manifest = json.loads(checked(decision_dir / "manifest.json", plan["decisionManifestSha256"]))
    registration_sha = manifest["registrationSha256"]
    freeze = json.loads(checked(PILOT / "registration.json", registration_sha))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    decision, entry, forecast_exit, portfolio_exit = [freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt")]
    endpoints = (decision, entry, forecast_exit, portfolio_exit)
    revision = policy["decisionQuote"]["revision"]
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        decision_dir / "decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    market_rows = {name: [] for name in ("closes", "dividends", "splits")}
    for name, digest in evidence["marketArtifacts"].items():
        market_rows[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), revision))
    prices = SHARED["quote_rows"](market_rows["closes"], "date")
    action_tickers = {row["act_symbol"] for kind in ("dividends", "splits") for row in market_rows[kind]
                      if decision <= row["ex_date"] <= portfolio_exit}
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    terminal_holdings = checked(xml, evidence["terminalHoldingsSha256"])
    results = {}
    records = {row["securityId"]: row for row in evidence["rows"]}
    visible = runpy.run_path(SHARED["VISIBLE"])["visible_blocks"]
    sessions = None
    for ticker, position in plan["positions"].items():
        security_id = position["securityId"]
        anchor, old = anchors[security_id], records[security_id]
        if (anchor["ticker"], anchor["issuerId"], old["ticker"], old["reason"]) != (
                ticker, position["issuerId"], ticker, "corporate-action-chain-unreviewed") or ticker in action_tickers:
            raise ValueError(f"Frozen identity or original action coverage differs for {ticker}")
        for file, pattern in position["filingChecks"].items():
            if not re.search(pattern, " ".join(visible(raw[file])), re.IGNORECASE):
                raise ValueError(f"Cannot corroborate the dividend history in {file}")
        quotes = continuing_closes(raw[position["series"]], ticker, position["exchange"], decision, portfolio_exit)
        if sessions is None:
            sessions = list(quotes)
        if sessions != list(quotes):
            raise ValueError(f"Daily sessions disagree for {ticker}")
        reference = {decision: Decimal(str(anchor["decisionPrice"])),
                     **{day: prices[(ticker, day)] for day in endpoints[1:]}}
        if any(quotes.get(day) != reference[day] for day in endpoints) or (
                old["fromExecution"]["entry"]["session"], old["fromExecution"]["entry"]["close"]) != (
                entry, float(reference[entry])):
            raise ValueError(f"Reconciled endpoint price differs for {ticker}")
        isin = security_id.removeprefix("ISIN:")
        filed = position.get("terminal13F")
        mark = terminal_13f(raw, isin[2:-1], filed, forecast_exit) if filed else SHARED["terminal_nport"](
            terminal_holdings, forecast_exit, {isin})[isin]
        if abs(mark - reference[forecast_exit]) > CENT:
            raise ValueError(f"Filed terminal mark disagrees for {ticker}")

        def path(start, end):
            return {"status": "filled", "entry": start, "actions": [],
                    "endQuotes": {security_id: {"session": end, "close": float(reference[end]),
                                                "source": evidence["marketSource"]}}}

        old.update({"reason": None, "terminalClassCorroborated": True,
                    "fromDecision": path({"session": decision, "close": float(reference[decision]),
                                          "source": "Frozen decision ledger"}, forecast_exit),
                    "fromExecution": path(old["fromExecution"]["entry"], portfolio_exit)})
        results[ticker] = {"securityId": security_id, "tradedSessions": len(quotes),
                           "filedTerminalSource": "State Street Form 13F" if filed else "SPY Form N-PORT",
                           "filings": list(position["filingChecks"])}
    evidence["continuingPositionSupplement"] = {"registrationSha256": checksum(registration),
                                                "priorEvidenceSha256": base["rawSha256"]}
    return evidence, results, previous, refs


def archive(raw):
    compressed = gzip.compress(raw, mtime=0)
    digest = checksum(compressed)
    dest = STORE / digest
    if dest.exists():
        checked(dest, digest)
    else:
        with dest.open("xb") as output:
            output.write(compressed)
    return {"objectSha256": digest, "rawSha256": checksum(raw), "bytes": len(compressed)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    evidence, additions, previous, refs = reconcile(args.sources, args.market)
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
    rows = {row["securityId"]: row for row in report["rows"]}
    for result in additions.values():
        row = rows[result["securityId"]]
        result["decisionWealthGross"] = row["fromDecision"]["gross"]
        result["executionWealthNet"] = row["fromExecution"]["net"]
        if result["decisionWealthGross"] is None or result["executionWealthNet"] is None:
            raise ValueError("A reconciled path could not be scored")
    rankings = {name: strategy for name, strategy in report["strategies"].items() if name != "eligible-equal-weight"}
    ranked = {row["securityId"] for strategy in rankings.values() for row in strategy["intended"]}
    strategies = {name: {key: strategy[key] for key in (
        "observedWeight", "unresolvedWeight", "documentedNetGrowthBounds")} for name, strategy in rankings.items()}
    prior_score = previous["archives"]["score"]
    prior_raw = gzip.decompress(checked(STORE / prior_score["objectSha256"], prior_score["objectSha256"]))
    if checksum(prior_raw) != prior_score["rawSha256"]:
        raise ValueError("The prior score digest differs")
    prior = json.loads(prior_raw)
    if any(report["strategies"][name]["intended"] != value["intended"] for name, value in prior["strategies"].items()):
        raise ValueError("Frozen portfolio weights changed during shareholder wealth reconciliation")
    for name, strategy in strategies.items():
        strategy["newlyObservedWeight"] = strategy["observedWeight"] - prior["strategies"][name]["observedWeight"]
    covered = sum(rows[security_id]["fromExecution"]["status"] == "observed" for security_id in ranked)
    receipt = {"schemaVersion": 1, "decisionManifestSha256": evidence["decisionManifestSha256"],
               "supplement": evidence["continuingPositionSupplement"], "coverage": report["coverage"],
               "selectedRankedSecurities": len(ranked), "unresolvedRankedSecurities": len(ranked) - covered,
               "strategies": strategies, "reviewedAdditions": additions, "sourceObjects": refs,
               "sourceCodeSha256": {file.name: checksum(file.read_bytes()) for file in (
                   Path(__file__), HELPERS, SHARED["VISIBLE"], Path("scripts/valuation-research-outcomes.ts"),
                   Path("scripts/valuation-research-wealth.ts"))},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
