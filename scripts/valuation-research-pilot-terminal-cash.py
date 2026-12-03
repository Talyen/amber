"""Recover nominal cash and terminal share marks for the June 2020 pilot."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess

BASE = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-nominal-continuation.py"))
PILOT, TERMINAL, CALENDAR, PUBLISHED, REGULAR, SHARED, EVENTS, ORDINARY = (
    BASE[key] for key in ("PILOT", "TERMINAL", "CALENDAR", "PUBLISHED", "REGULAR", "SHARED", "EVENTS", "ORDINARY")
)
archive, checked, checksum, quoted, read_archive, verify_terms = (
    BASE[key] for key in ("archive", "checked", "checksum", "quoted", "read_archive", "verify_terms")
)


def honeywell_cash(raw, sources, spec, published, archived, first, end):
    name = spec["exchangeCalendar"]
    missing = spec["exchangeDateRepair"]
    doc = json.loads(raw[name])
    rows = doc["data"]["dividends"]["rows"]
    undated, = [row for row in rows if row["exOrEffDate"] == "N/A"]
    dated = {**undated, "exOrEffDate": datetime.fromisoformat(missing["ex"]).strftime("%m/%d/%Y")}
    if undated != missing["exchangeRow"] or rows.count(dated) != 1 or missing["ex"] not in archived:
        raise ValueError("The Honeywell calendar's undated row differs from the dated payment")
    rows.remove(undated)
    payments = PUBLISHED["exchange_distributions"](
        {**raw, name: json.dumps(doc).encode()}, sources, name, "HON", first, end)
    divisor = Decimal(spec["vendorDividendDivisor"])
    if not (payments.keys() == published.keys() == archived.keys()
            and all((amount / divisor, paid) == payments[day] for day, (amount, paid) in published.items())):
        raise ValueError("The Honeywell cash calendars do not reconcile in original share units")
    return payments


def sealed_air_cash(raw, spec, published, first, end):
    name = spec["dividendCalendar"]
    text = raw[name].decode()
    if "<title>Sealed Air (SEE) Dividend History" not in text:
        raise ValueError("The dividend calendar does not identify Sealed Air")
    vendor = {}
    pattern = r'\{dt:"([\d-]+)",amt:"\$([\d.]+)",dec:"[^"]+",record:"([\d-]+)",pay:"([\d-]+)"\}'
    for day, amount, record, pay in re.findall(pattern, text):
        if first < day <= end:
            if day in vendor or not day <= record <= pay:
                raise ValueError(f"Unexpected Sealed Air calendar record on {day}")
            vendor[day] = (Decimal(amount), record, pay)
    corrected = dict(published)
    for record, day in spec["recordDateCorrections"].items():
        value = corrected.pop(record)
        if day in corrected or vendor[day] != (value[0], record, value[1]):
            raise ValueError(f"The Sealed Air record and ex-dates differ on {day}")
        corrected[day] = value
    if len(vendor) < spec["minCalendarOverlap"] or any(
            corrected.get(day) != (amount, paid) for day, (amount, _, paid) in vendor.items()):
        raise ValueError("The two Sealed Air dividend calendars differ")
    return corrected


def filing_proofs(raw, spec, payments):
    name = spec["facts"]
    issuer = json.loads(raw[name], parse_float=Decimal)
    proofs = {day: {**receipt, "file": name}
              for day, receipt in REGULAR["filed_cash"](raw[name], spec, payments, {}).items()}
    for day, declaration in spec.get("cumulativeDeclarations", {}).items():
        if day in proofs:
            raise ValueError(f"A separately registered cumulative cash record may be unnecessary on {day}")
        rows = issuer["facts"]["us-gaap"][declaration["tag"]]["units"]["USD/shares"]
        original = []
        for period in (declaration["before"], declaration["after"]):
            row, = [r for r in rows if r.get("start") == declaration["start"]
                    and r["end"] == period["end"] and r["accn"] == period["accession"]]
            if row["val"] != Decimal(period["amount"]):
                raise ValueError(f"The filed cumulative amount has changed on {period['end']}")
            original.append(row["val"])
        quarters = [amount for ex, (amount, paid) in payments.items()
                    if declaration["before"]["end"] < ex <= paid <= declaration["after"]["end"]]
        if quarters != [payments[day][0]] or original[1] - original[0] != quarters[0]:
            raise ValueError(f"The reported cumulative dividends do not establish the payment on {day}")
        proofs[day] = {"file": name, **declaration}
    if proofs.keys() != payments.keys():
        raise ValueError(f"Missing issuer cash evidence for {sorted(payments.keys() - proofs.keys())}")
    return {day: proofs[day] for day in sorted(proofs)}


def resolve(ticker, spec, raw, sources, original, spy, rows, anchors, market_source, dates):
    first, entry, forecast, end = dates
    sid = spec["securityId"]
    row, anchor = rows[sid], anchors[sid]
    if (anchor["ticker"], anchor["issuerId"], row["reason"], row["terminalClassCorroborated"]) != (
            ticker, spec["issuerId"], "corporate-action-chain-unreviewed", "terminalFund" not in spec
    ) or row.get("documentedBounds"):
        raise ValueError(f"The starting security differs for {ticker}")
    if any(action["act_symbol"] == ticker for action in original["splits"]):
        raise ValueError(f"An in-window split is present for {ticker}")
    for event in spec["postHorizonEvents"]:
        verify_terms(raw, event)
        if event["date"] <= end:
            raise ValueError(f"The registered later action precedes the exit for {ticker}")

    fill, decision, trade_marks = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    old_rows = [item for item in original["dividends"] if item["act_symbol"] == ticker]
    old_amounts = {item["ex_date"]: Decimal(item["amount"]) for item in old_rows}
    recorded, marks, cross = REGULAR["source_tables"](raw, ticker, {})
    published = {day: terms for day, terms in recorded.items() if first < day <= end}
    if ticker == "HON":
        payments = honeywell_cash(raw, sources, spec, published, old_amounts, first, end)
        cash_marks = SHARED["quote_rows"](old_rows, "ex_date")
        quotes, basis = BASE["nominal_quotes"](ticker, spec, raw, (forecast, end), trade_marks, cash_marks,
                                             payments.keys() | {forecast, end})
    else:
        payments = sealed_air_cash(raw, spec, published, first, end)
        for day in spec["recordDateCorrections"]:
            marks.pop(day)
        quotes = CALENDAR["CASH"]["price_series"](raw, {**spec["priceSeries"], "ticker": ticker}, sources)
        basis = None
    if len(payments) != spec["cashCount"]:
        raise ValueError(f"The verified cash inventory has changed for {ticker}")
    proofs = filing_proofs(raw, spec, payments)
    # The common reinvestment verifier uses this name for the primary quote source.
    price_source = spec.get("priceSeries", {}).get("history", f"{ticker.lower()}-batch-hist.json")
    aliases = {**sources, f"{ticker.lower()}-batch-hist.json": sources[price_source]}
    amounts, prices, provenance, recovered, _ = CALENDAR["reinvestment_prices"](
        raw, aliases, ticker, spec, quotes, old_rows, payments, marks, cross, market_source)
    if any(quotes[day] != trade_marks[ticker, day] for day in (forecast, end)):
        raise ValueError(f"Nominal market exits disagree for {ticker}")
    isin = sid.removeprefix("ISIN:")
    official = SHARED["terminal_nport"](TERMINAL["fund_bytes"](raw, spy, spec), forecast, {isin})[isin]
    if official != quotes[forecast]:
        raise ValueError(f"The dated terminal share-class mark differs for {ticker}")

    actions = ORDINARY["cash_actions"](sid, amounts, prices, lambda day: sources[proofs[day]["file"]]["source"], provenance)

    def path(start, stop):
        return {"status": "filled", "entry": start, "actions": actions,
                "endQuotes": {sid: quoted(stop, quotes[stop], market_source if basis else sources[price_source]["source"])}}

    row.update({"reason": None, "terminalClassCorroborated": True,
                "fromDecision": path(decision, forecast), "fromExecution": path(fill, end)})
    return {"securityId": sid, "cashCount": len(payments), "cashFilings": proofs, "priceBasis": basis,
            "terminalFund": spec.get("terminalFund", {}).get("file"), "terminalCloses": {
                day: str(quotes[day]) for day in (forecast, end)}, "recoveredCloses": recovered,
            "cashDateRepair": spec.get("exchangeDateRepair", spec.get("recordDateCorrections", {}))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "terminal-cash-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "nominal-continuation-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Terminal cash supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for file, digest in evidence["marketArtifacts"].items():
        kind = file.split("-")[0]
        if kind in ("closes", "dividends", "splits"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / file, digest), policy["decisionQuote"]["revision"]))
    spy, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(spy, evidence["terminalHoldingsSha256"])
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {
        ticker: resolve(ticker, spec, raw, plan["sources"], original, fund, rows, anchors, evidence["marketSource"], dates)
        for ticker, spec in plan["positions"].items()
    }
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["terminalCashSupplement"] = provenance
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
    TERMINAL["verify_changes"](report, read_archive(prior["archives"]["score"]), positions)
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"],
               "supplement": provenance, "coverage": report["coverage"], "positions": positions, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
