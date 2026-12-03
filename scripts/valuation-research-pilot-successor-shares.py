"""Replay original pilot holdings through verified exits and surviving common shares."""

import argparse
from collections import defaultdict
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess

CONTINUITY = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-continuity-actions.py"))
ORDINARY, EVENTS, PILOT, SHARED, TERMINAL, checked, checksum, archive, read_archive, quoted = (
    CONTINUITY[k] for k in ("ORDINARY", "EVENTS", "PILOT", "SHARED", "TERMINAL", "checked", "checksum",
                           "archive", "read_archive", "quoted")
)
CASH = TERMINAL["CASH"]
REGULAR, verify_terms, verify_payouts = (CONTINUITY[k] for k in ("REGULAR", "verify_terms", "verify_payouts"))


def predecessor_cash(raw, sources, spec, original, dates, independent, market_source):
    first, last = dates
    ticker, security_id = spec["ticker"], spec["securityId"]
    cash_file = f"{ticker.lower()}-batch-digrin.htm"
    published, displayed, _ = REGULAR["source_tables"]({cash_file: raw[cash_file]}, ticker, {})
    payments = {day: payment for day, payment in published.items() if first < day <= last}
    archived_cash = [row for row in original["dividends"] if row["act_symbol"] == ticker]
    amounts = {row["ex_date"]: Decimal(row["amount"]) for row in archived_cash}
    added = spec.get("addedCashCloses", {})
    if (len(archived_cash) != len(amounts) or len(payments) != spec["cashCount"] or amounts.keys() - payments.keys()
            or payments.keys() - amounts.keys() != added.keys()
            or any(payments[day][0] != amount for day, amount in amounts.items())):
        raise ValueError(f"The predecessor's cash calendar does not reconcile for {ticker}")
    if any(row["act_symbol"] == ticker for row in original["splits"]):
        raise ValueError(f"An unexpected split was recorded for {ticker}")
    proofs = verify_payouts(raw, spec, payments)
    marks = SHARED["quote_rows"](archived_cash, "ex_date")
    if marks.keys() != {(ticker, day) for day in amounts}:
        raise ValueError(f"The predecessor's historical ex-date closes are incomplete for {ticker}")
    recovered = {}
    quote_sources = {day: market_source for day in amounts}
    for day, proof in sorted(added.items()):
        if proof:
            verify_terms(raw, proof)
        mark = Decimal(proof["close"]) if proof else independent.get(day)
        if mark is None or mark != displayed.get(day):
            raise ValueError(f"The added cash event lacks a corroborated ex-date close for {ticker} on {day}")
        recovered[day] = mark
        quote_sources[day] = sources[proof["file"] if proof else spec["history"]]["source"]
    for (_, day), mark in marks.items():
        if independent.get(day, displayed.get(day)) != mark:
            raise ValueError(f"Independent predecessor reinvestment close differs for {ticker} on {day}")
    prices = {**{day: mark for (_, day), mark in marks.items()}, **recovered}
    actions = ORDINARY["cash_actions"](security_id, {day: payment[0] for day, payment in payments.items()}, prices,
                                       lambda day: sources[proofs[day]["file"]]["source"], quote_sources)
    return actions, proofs, {day: str(mark) for day, mark in recovered.items()}


def terminal_paths(raw, sources, spec, dates, quotes, old_closes, terminal_fund):
    ticker, sid = spec["ticker"], spec["securityId"]
    forecast, end = dates
    isin = sid.removeprefix("ISIN:")
    fund = TERMINAL["fund_bytes"](raw, terminal_fund, spec)
    mark = SHARED["terminal_nport"](fund, forecast, {isin})[isin]
    if abs(mark - quotes[forecast]) > Decimal(".01") or max(quotes) != end:
        raise ValueError(f"The registered terminal security or trading session differs for {ticker}")
    for day in (forecast, end):
        if old_closes[(ticker, day)] != quotes[day]:
            raise ValueError(f"Independent terminal print differs on {ticker} {day}")
    return {day: {sid: quoted(day, quotes[day], sources[spec["history"]]["source"])} for day in dates}


def successor_paths(raw, sources, spec, dates, quotes, evidence, previous_rows):
    rename = spec["replacement"]
    _, entry, forecast, end = dates
    effective, last = rename["effective"], rename["lastTrading"]
    next_id, sid = rename["securityId"], spec["securityId"]
    donor = evidence[next_id]
    if (not entry < last < effective < forecast or max(quotes) != last or rename["lastClose"] != str(quotes[last])
            or not donor["terminalClassCorroborated"] or donor["reason"] is not None or sid == next_id
            or any(previous_rows[next_id][clock]["status"] != "observed" for clock in ("fromDecision", "fromExecution"))):
        raise ValueError(f"The registered exchange or successor holding differs for {spec['ticker']}")
    for proof in rename["proofs"]:
        verify_terms(raw, proof)
    trading = {"type": "exit", "session": effective, "securityId": sid,
               "source": sources[rename["proofs"][0]["file"]]["source"],
               "successor": {"securityId": next_id, "sharesPerOld": float(Decimal(rename["sharesPerOld"]))}}
    forecast_path, portfolio_path = (donor[k] for k in ("fromDecision", "fromExecution"))
    if (forecast_path["actions"] != portfolio_path["actions"]
            or any(set(path["endQuotes"]) != {next_id} or path["endQuotes"][next_id]["session"] != day
                   for path, day in ((forecast_path, forecast), (portfolio_path, end)))
            or any(action["securityId"] != next_id for action in portfolio_path["actions"])):
        raise ValueError(f"The successor wealth history cannot be spliced at {effective}")
    same_day = [action for action in portfolio_path["actions"] if action["session"] == effective]
    if entitlement := rename.get("sameSessionDividend"):
        for proof in entitlement["proofs"]:
            verify_terms(raw, proof)
        if (len(same_day) != 1 or same_day[0]["type"] != "dividend"
                or Decimal(str(same_day[0]["amount"])) != Decimal(entitlement["amount"])
                or not effective < entitlement["record"] <= entitlement["paid"]):
            raise ValueError(f"The documented successor dividend differs at {effective}")
    elif same_day:
        raise ValueError(f"Successor actions on {effective} need a dated entitlement")
    inherited = [action for action in portfolio_path["actions"] if action["session"] > effective]
    return [trading, *same_day, *inherited], {forecast: forecast_path["endQuotes"], end: portfolio_path["endQuotes"]}


def add_path(raw, sources, spec, dates, original, evidence, anchors, previous_rows, fund, market_source):
    first, entry, forecast, end = dates
    ticker, sid = spec["ticker"], spec["securityId"]
    row, anchor = evidence[sid], anchors[sid]
    if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (
            ticker, spec["issuerId"], "corporate-action-chain-unreviewed") or row.get("documentedBounds"):
        raise ValueError(f"Unexpected unresolved starting identity for {ticker}")
    fill, decision, old_closes = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    if spec.get("replacement"):
        reader = CASH["RANKED"]["PRIOR"]["REPLAY"]["archived_closes"]
        prices = reader(raw[spec["history"]])
    else:
        file = spec["history"]
        series = json.loads(raw[file])
        series["data"] = [row for row in series["data"] if first <= row["t"] <= end]
        prices = CASH["price_series"]({file: json.dumps(series).encode()}, spec, sources)
    overlaps = {day: px for (_, day), px in old_closes.items() if day in prices}
    if (len(overlaps) < spec["minPriceOverlaps"] or any(prices[day] != px for day, px in overlaps.items())
            or (first in prices and prices[first] != Decimal(str(decision["close"])))):
        raise ValueError(f"Archived market identity or share units disagree for {ticker}")
    for proof in spec.get("continuityProofs", []):
        verify_terms(raw, proof)
    last = spec.get("replacement", {}).get("lastTrading", end)
    actions, proofs, recovered = predecessor_cash(raw, sources, spec, original, (first, last), prices, market_source)
    if spec.get("replacement"):
        future, ends = successor_paths(raw, sources, spec, dates, prices, evidence, previous_rows)
        actions.extend(future)
    else:
        ends = terminal_paths(raw, sources, spec, (forecast, end), prices, old_closes, fund)

    def path(start, day):
        return {"status": "filled", "entry": start, "actions": actions, "endQuotes": ends[day]}

    row.update({"reason": None, "terminalClassCorroborated": True, "fromDecision": path(decision, forecast),
                "fromExecution": path(fill, end)})
    return {"securityId": sid, "parentCashFilings": proofs, "addedCashCloses": recovered,
            "overlappingMarketCloses": sorted(overlaps), "replacement": spec.get("replacement"),
            "terminal": {day: {key: value["close"] for key, value in end_marks.items()} for day, end_marks in ends.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "successor-shares-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "continuity-actions-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    previous = read_archive(prior["archives"]["score"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("The successor study belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    revision = policy["decisionQuote"]["revision"]
    for file, digest in evidence["marketArtifacts"].items():
        kind = file.split("-")[0]
        if kind in ("closes", "dividends", "splits"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / file, digest), revision))
    xml, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(xml, evidence["terminalHoldingsSha256"])
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    indexed = {row["securityId"]: row for row in evidence["rows"]}
    previous_rows = {row["securityId"]: row for row in previous["rows"]}
    positions = {ticker: add_path(raw, plan["sources"], spec, dates, original, indexed, anchors, previous_rows, fund,
                                 evidence["marketSource"]) for ticker, spec in plan["positions"].items()}
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["successorSharesSupplement"] = provenance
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
    TERMINAL["verify_changes"](report, previous, positions)
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "positions": positions, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
