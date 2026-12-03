"""Reconcile filed dividend calendars, exact cash amounts, and nominal closes."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess

PUBLISHED = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-published-dividends.py"))
ORDINARY, EVENTS, PILOT, SHARED, TERMINAL, checked, checksum, archive, read_archive, quoted = (
    PUBLISHED[k] for k in ("ORDINARY", "EVENTS", "PILOT", "SHARED", "TERMINAL", "checked", "checksum",
                          "archive", "read_archive", "quoted")
)
CASH = TERMINAL["CASH"]
REGULAR, TRACK, verify_terms = (ORDINARY[k] for k in ("REGULAR", "TRACK", "verify_terms"))


def issuer_history(raw, spec, first, end):
    """Read the factual cells of the archived issuer calendar."""
    file = spec["issuerCalendar"]
    observed = {}
    corrections = spec.get("issuerDateCorrections", {})
    corrected = {}
    for line, row in enumerate(TRACK["REPLAY"]["table"](raw[file])):
        if len(row) != spec["issuerRowLength"]:
            continue
        try:
            declared, printed, record, paid = (datetime.strptime(value, "%m/%d/%y").date().isoformat()
                                               for value in row[:4])
        except ValueError:
            continue
        day = corrections.get(printed, printed)
        if not first < day <= end:
            continue
        amount = Decimal(row[4].split()[0].removeprefix("$"))
        currency = row[5] if len(row) == 6 else row[4].split()[-1]
        if day in observed or not declared <= day <= record <= paid or amount <= 0 or currency not in ("USD", "U.S. Currency"):
            raise ValueError(f"Invalid issuer calendar row {line} in {file}")
        if day != printed and record != day:
            raise ValueError(f"The corrected date must match the T+1 record date in {file}")
        if day != printed:
            corrected[printed] = day
        observed[day] = (amount, paid, {"file": file, "line": line, "printedExDate": printed, "record": record})
    if corrected != corrections:
        raise ValueError(f"Unverified issuer date correction in {file}")
    return observed


def payouts(raw, sources, ticker, spec, first, end):
    prefix = ticker.lower()
    names = (f"{prefix}-batch-digrin.htm", f"{prefix}-batch-crosscheck.htm")
    market, marks, cross = REGULAR["source_tables"]({name: raw[name] for name in names if name in raw}, ticker, {})
    payments = {day: terms for day, terms in market.items() if first < day <= end}
    for duplicate, retained in spec.get("vendorDuplicates", {}).items():
        if duplicate == retained or payments[duplicate] != payments[retained]:
            raise ValueError(f"Vendor rows disagree on the duplicate payout for {ticker} on {duplicate}")
        del payments[duplicate]
    for printed, actual in spec.get("vendorDateCorrections", {}).items():
        if actual in payments:
            raise ValueError(f"Duplicate revised payout date for {ticker}: {actual}")
        payments[actual] = payments.pop(printed)
        marks.pop(printed, None)

    proof = {}
    if source := spec.get("facts"):
        raw_facts = raw[source]
        filing = json.loads(raw_facts)
        if str(filing["cik"]).zfill(10) != spec["issuerId"]:
            raise ValueError(f"Wrong Company Facts issuer for {ticker}")
        if isinstance(filing["cik"], str):
            filing["cik"] = int(filing["cik"])
            raw_facts = json.dumps(filing).encode()
        proof.update({day: {"file": source, **terms} for day, terms in
                      REGULAR["filed_cash"](raw_facts, spec, payments, cross).items()})
    if spec.get("issuerCalendar"):
        observed = issuer_history(raw, spec, first, end)
        if {day: row[:2] for day, row in observed.items()} != payments:
            raise ValueError(f"Issuer and market dividend schedules differ for {ticker}")
        proof.update({day: row[2] for day, row in observed.items()})
    if source := spec.get("exchangeCalendar"):
        exchange = PUBLISHED["exchange_distributions"](raw, sources, source, ticker, first, end)
        if exchange != payments:
            raise ValueError(f"Exchange and market dividend schedules differ for {ticker}")
        if spec.get("allowExchangeOnly"):
            for day in exchange:
                proof.setdefault(day, {"file": source})
    if source := spec.get("settlementCalendar"):
        rows = TRACK["REPLAY"]["table"](raw[source])
        for day, term in spec["settlementCalendarRows"].items():
            amount, paid = payments[day]
            match = [row for row in rows if len(row) == 5 and row[0] == day and row[3] == term and row[4] == paid]
            if len(match) != 1 or Decimal(match[0][1].removeprefix("$")) != amount:
                raise ValueError(f"An amended market ex-date lacks confirmation for {ticker} on {day}")

    for day, declaration in spec.get("cashProofs", {}).items():
        verify_terms(raw, declaration)
        if payments[day] != (Decimal(declaration["amount"]), declaration["paid"]):
            raise ValueError(f"Filed dividend terms differ for {ticker} on {day}")
        proof[day] = {"file": declaration["file"]}
    if proof.keys() != payments.keys() or len(payments) != spec["cashCount"]:
        raise ValueError(f"Incomplete cash history for {ticker}: {sorted(payments.keys() - proof.keys())}")
    return payments, proof, marks, cross


def reinvestment_prices(raw, sources, ticker, spec, quotes, old_rows, payments, marks, cross, market_source):
    old = {row["ex_date"]: Decimal(row["amount"]) for row in old_rows}
    amounts = {day: row[0] for day, row in payments.items()}
    if (len(old_rows) != len(old) or sorted(amounts.keys() - old.keys()) != spec.get("addedDates", [])
            or sorted(old.keys() - amounts.keys()) != spec.get("discardedDates", [])):
        raise ValueError(f"The original cash coverage differs for {ticker}")
    nominal = {day: {"archive": str(old[day]), "actual": str(amounts[day])} for day in sorted(old.keys() & amounts.keys())
               if old[day] != amounts[day]}
    if nominal != spec.get("nominalCorrections", {}) or any(
            abs(old[day] - amounts[day]) > Decimal(".0005") for day in nominal):
        raise ValueError(f"Unexpected changes to archived nominal dividends for {ticker}")
    archived = SHARED["quote_rows"](old_rows, "ex_date")
    second = CASH["price_series"](raw, {**spec["secondaryPrices"], "ticker": ticker}, sources) if spec.get("secondaryPrices") else {}
    price_file = f"{ticker.lower()}-batch-hist.json"
    recovered, prices, provenance = {}, {}, {}
    for day in sorted(amounts):
        if (ticker, day) in archived:
            price = archived[ticker, day]
            if (quotes.get(day) or second.get(day) or marks.get(day)) != price:
                raise ValueError(f"Archived reinvestment close differs for {ticker} on {day}")
            provenance[day] = market_source
        else:
            price = quotes.get(day)
            cross_check = cross.get(day)
            if price is None or not (price == second.get(day) or price == marks.get(day) or
                                     (cross_check is not None and cross_check[:2] == payments[day] and price == cross_check[3])):
                raise ValueError(f"Independent reinvestment close unavailable for {ticker} on {day}")
            recovered[day] = str(price)
            provenance[day] = sources[price_file]["source"]
        prices[day] = price
    if sorted(recovered) != spec.get("recoveredCloses", []):
        raise ValueError(f"The missing reinvestment prices changed for {ticker}")
    return amounts, prices, provenance, recovered, nominal


def resolve(ticker, spec, raw, sources, original, fund, evidence, anchors, market_source, dates):
    first, entry, forecast, end = dates
    sid = spec["securityId"]
    row, anchor = evidence[sid], anchors[sid]
    if (anchor["ticker"], anchor["issuerId"], row["reason"], row["terminalClassCorroborated"]) != (
            ticker, spec["issuerId"], "corporate-action-chain-unreviewed", True) or row.get("documentedBounds"):
        raise ValueError(f"Wrong unresolved security for {ticker}")
    if any(split["act_symbol"] == ticker for split in original["splits"]):
        raise ValueError(f"An unreviewed split appears for {ticker}")
    for proof in spec.get("terms", []):
        verify_terms(raw, proof)
    fill, decision, archived_closes = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    price_file = f"{ticker.lower()}-batch-hist.json"
    quotes = TRACK["nasdaq_closes"](raw[price_file], ticker)
    overlap = {day for _, day in archived_closes if day in quotes}
    if (min(quotes), max(quotes), len(quotes)) != ("2020-11-27", end, 1152) or len(overlap) < 4 or not {forecast, end} <= overlap:
        raise ValueError(f"Missing required price anchors for {ticker}")
    if any(archived_closes[ticker, day] != quotes[day] for day in overlap):
        raise ValueError(f"Rescaled or mismatched market history for {ticker}")
    isin = sid.removeprefix("ISIN:")
    mark = SHARED["terminal_nport"](fund, forecast, {isin})[isin]
    if abs(mark - quotes[forecast]) > Decimal(".01"):
        raise ValueError(f"Wrong terminal issue class or price for {ticker}")
    payments, proof, marks, cross = payouts(raw, sources, ticker, spec, first, end)
    old_rows = [r for r in original["dividends"] if r["act_symbol"] == ticker]
    amounts, cash_closes, price_sources, recovered, nominal = reinvestment_prices(
        raw, sources, ticker, spec, quotes, old_rows, payments, marks, cross, market_source)
    actions = ORDINARY["cash_actions"](sid, amounts, cash_closes,
                                       lambda day: sources[proof[day]["file"]]["source"], price_sources)

    def path(start, stop):
        return {"status": "filled", "entry": start, "actions": actions,
                "endQuotes": {sid: quoted(stop, quotes[stop], sources[price_file]["source"])}}

    row.update({"reason": None, "fromDecision": path(decision, forecast), "fromExecution": path(fill, end)})
    return {"securityId": sid, "cashFilings": proof, "cashCount": len(payments), "nominalCorrections": nominal,
            "issuerDateCorrections": spec.get("issuerDateCorrections", {}),
            "vendorDateCorrections": spec.get("vendorDateCorrections", {}),
            "discardedVendorDuplicates": spec.get("vendorDuplicates", {}),
            "recoveredCloses": recovered, "priceAnchors": sorted(overlap)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "dividend-calendar-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "successor-shares-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Dividend calendars belong to another decision")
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
    document, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(document, evidence["terminalHoldingsSha256"])
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {ticker: resolve(ticker, spec, raw, plan["sources"], original, fund, rows, anchors,
                                 evidence["marketSource"], dates)
                 for ticker, spec in plan["positions"].items()}
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["dividendCalendarSupplement"] = provenance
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
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "positions": positions, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
