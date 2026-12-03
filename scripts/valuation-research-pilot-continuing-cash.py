"""Reconcile continuing share classes with the original regular cash payments."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess

SPLIT = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-split-wealth.py"))
PILOT, SHARED, TRACK, REGULAR = (SPLIT[k] for k in ("PILOT", "SHARED", "TRACK", "REGULAR"))
checked, checksum, archive, read_archive, quoted, cash_actions, verify_terms, filing_text, exchange_calendar = (
    SPLIT[k] for k in ("checked", "checksum", "archive", "read_archive", "quoted", "cash_actions",
                      "verify_terms", "filing_text", "exchange_calendar")
)
CENT = Decimal(".01")
DATE = REGULAR["DATE"]


def read_exchange(raw, sources, file, ticker, first, end):
    result = {}
    for row in exchange_calendar(raw, sources, file, ticker):
        day = datetime.strptime(row["exOrEffDate"], "%m/%d/%Y").date().isoformat()
        if first < day <= end:
            if day in result or row["type"] != "Cash" or row["currency"] != "USD":
                raise ValueError(f"Unexpected exchange dividend for {ticker} on {day}")
            declared, record, paid = (datetime.strptime(row[key], "%m/%d/%Y").date().isoformat()
                                      for key in ("declarationDate", "recordDate", "paymentDate"))
            if not declared <= day <= record <= paid:
                raise ValueError(f"Invalid exchange dates for {ticker} on {day}")
            result[day] = (Decimal(row["amount"].removeprefix("$")), paid, declared, record)
    return result


def proof_exchange_filing(document, row):
    amount, paid, declared, record = row
    # Form 10-K cash tables give the exact amount and the three exchange reference dates.
    dates = [datetime.fromisoformat(day).strftime("%B %d, %Y").replace(" 0", " ") for day in (declared, record, paid)]
    return any(" ".join((f"${printed}", *dates)) in document for printed in (str(amount), f"{amount:.2f}"))


def verify_cash(archive_ticker, ticker, spec, raw, original, quotes, sources, market_source, first, end):
    key = ticker.lower()
    payments, secondary, cross = REGULAR["source_tables"](raw, ticker, {})
    payout_file = f"{key}-batch-digrin.htm"
    quote_file = f"{key}-batch-hist.json"
    non_usd = {}
    if "discardedCurrency" in spec:
        table = TRACK["REPLAY"]["table"](raw[payout_file])
        for row in table:
            if len(row) == 5 and DATE.fullmatch(row[0]) and row[0] in payments:
                day, currency = row[0], row[2].split()[1]
                if currency == spec["discardedCurrency"]:
                    non_usd[day] = currency
                elif currency != "USD":
                    raise ValueError(f"Unreviewed payout currency for {ticker}")
        deleted = sorted(day for day in non_usd if first < day <= end)
        if deleted != spec["discardedCurrencyDates"]:
            raise ValueError(f"Discarded currency dates differ for {ticker}")
        payments = {day: cash for day, cash in payments.items() if day not in non_usd}
    exchange_file = spec.get("exchangeCalendar")
    calendar = read_exchange(raw, sources, exchange_file, ticker, first, end) if exchange_file else {}
    if exchange_file:
        reported = {day: cash[:2] for day, cash in calendar.items()}
        rejected = spec.get("rejectedPayoutDates", {})
        expected_rejected = {day: payments[day][0] for day in payments.keys() - reported.keys() if first < day <= end}
        if expected_rejected != {day: Decimal(amount) for day, amount in rejected.items()}:
            raise ValueError(f"Unreconciled vendor cash flags for {ticker}")
        payments = {day: cash for day, cash in payments.items() if day not in rejected}
        if any(payments.get(day) != cash for day, cash in reported.items()):
            raise ValueError(f"Vendor and exchange cash calendars disagree for {ticker}")
    rows = [row for row in original if row["act_symbol"] == archive_ticker]
    archived = {r["ex_date"]: Decimal(r["amount"]) for r in rows}
    archive_quotes = SHARED["quote_rows"](rows, "ex_date")
    amounts = {day: amount for day, (amount, _) in payments.items() if first < day <= end}
    added, revised = set(spec.get("added", {})), spec.get("revisedArchiveDates", {})
    moved = set(revised.values())
    if (len(archived) != len(rows) or len(amounts) != spec["cashCount"] or len(moved) != len(revised)
            or moved & added or moved - amounts.keys()
            or amounts.keys() - archived.keys() != added | (moved - archived.keys())
            or archived.keys() - amounts.keys() != revised.keys()):
        raise ValueError(f"Cash dates differ for {ticker}; additions={sorted(amounts.keys() - archived.keys())}, removals={sorted(archived.keys() - amounts.keys())}")
    for previous, correct in revised.items():
        previous_amount = archived[previous]
        if (correct not in calendar or previous_amount != amounts[correct]
                or (correct in archived and previous_amount != archived[correct])):
            raise ValueError(f"Revised date cash or independent calendar differs for {ticker} {correct}")
    if any(abs(archived[day] - amounts[day]) > Decimal(".0005") for day in archived.keys() & amounts.keys()):
        raise ValueError(f"Original cash basis differs for {ticker}")

    fact_file = f"{key}-batch-facts.json"
    declared = dict(cross)
    for day, (amount, paid, declaration, _) in calendar.items():
        declared.setdefault(day, (amount, paid, declaration, None))
    filings = REGULAR["filed_cash"](raw[fact_file], spec, payments, declared)
    proof_files = {}
    for period in spec.get("filedRegularPeriods", []):
        verify_terms(raw, period)
        amount, total = (Decimal(period[key]) for key in ("amount", "total"))
        matching = {day: cash for day, (cash, paid) in payments.items() if period["firstPaid"] <= paid <= period["lastPaid"]}
        if (not matching or set(matching.values()) != {amount} or sum(matching.values()) != total
                or matching.keys() - amounts.keys()):
            raise ValueError(f"Filed recurring dividends do not match the payout calendar for {ticker}")
        proof_files.update(dict.fromkeys(matching, period["file"]))
    for day, proof in spec.get("cashProof", {}).items():
        verify_terms(raw, proof)
        if payments[day] != (Decimal(proof["amount"]), proof["paid"]):
            raise ValueError(f"Filed cash terms differ for {ticker} on {day}")
        proof_files[day] = proof["file"]
    for file, dates in spec.get("filedTables", {}).items():
        text = filing_text(raw[file], file)
        for day in dates:
            if day not in calendar or not proof_exchange_filing(text, calendar[day]):
                raise ValueError(f"Filed payment row differs for {ticker} on {day}")
            proof_files[day] = file
    missing = amounts.keys() - (filings.keys() | proof_files.keys())
    if missing:
        raise ValueError(f"Missing filed nominal cash for {ticker}: {sorted(missing)}")

    prices, price_sources, recovered = {}, {}, {}
    for day in sorted(amounts):
        archived_quote = archive_quotes.get((archive_ticker, day))
        quote = quotes.get(day)
        other = cross.get(day)
        independent = other is not None and other[:2] == payments[day] and other[3] == quote
        equal_quotes = quote is not None and quote == secondary.get(day)
        if day in added:
            rule = spec["added"][day]
            if rule == "payout-and-close":
                supported = independent
            elif rule == "exchange-calendar":
                supported = day in calendar and (equal_quotes or independent)
            elif rule == "filed-payment":
                supported = day in proof_files and equal_quotes
            else:
                raise ValueError(f"Unsupported dividend addition method for {ticker}")
            if not supported:
                raise ValueError(f"Unverified cash or reinvestment close for {ticker} on {day}")
        if archived_quote is not None:
            if archived_quote != (quote if quote is not None else secondary.get(day)):
                raise ValueError(f"Original cash quote differs for {ticker} on {day}")
            prices[day], price_sources[day] = archived_quote, market_source
        elif quote is not None and (equal_quotes or independent):
            prices[day], price_sources[day] = quote, sources[quote_file]["source"]
            recovered[day] = str(quote)
        else:
            raise ValueError(f"Missing independently verified cash quote for {ticker} on {day}")
    corrections = {day: {"archivedAmount": str(archived[day]), "nominalAmount": str(amounts[day])}
                   for day in sorted(archived.keys() & amounts.keys()) if archived[day] != amounts[day]}
    if corrections != spec.get("correctedAmounts", {}):
        raise ValueError(f"Unregistered change in nominal cash for {ticker}")
    proof_trace = {day: ({"file": proof_files[day]} if day in proof_files else filings[day]) for day in sorted(amounts)}
    actions = cash_actions(spec["securityId"], amounts, prices,
                           lambda day: sources[proof_files.get(day, fact_file)]["source"], price_sources)
    return actions, {"cashDistributions": len(actions), "addedDistributions": sorted(added),
                     "revisedArchiveDates": revised, "recoveredCloses": recovered, "cashAmountCorrections": corrections,
                     "discardedVendorPayoutDates": spec.get("rejectedPayoutDates", {}),
                     "discardedNonUsdVendorDates": {day: non_usd[day] for day in sorted(non_usd) if first < day <= end},
                     "filedCash": proof_trace}


def add_paths(plan, raw, original, fund, evidence, anchors, dates):
    first, entry, forecast, end = dates
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {}
    for original_ticker, spec in plan["positions"].items():
        ticker = spec.get("marketTicker", original_ticker)
        sid = spec["securityId"]
        anchor, row = anchors[sid], rows[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (
                original_ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Continuity or original identity differs for {original_ticker}")
        filed_identity = spec.get("terminal13F")
        if not row["terminalClassCorroborated"] and not filed_identity:
            raise ValueError(f"Missing terminal class identifier for {ticker}")
        if ticker != original_ticker:
            proof = spec["symbolChange"]
            verify_terms(raw, proof)
            if sid.removeprefix("ISIN:")[2:-1] not in "".join(proof["patterns"]):
                raise ValueError(f"Missing security identifier for ticker change to {ticker}")
        if any(r["act_symbol"] in (original_ticker, ticker) for r in original["splits"]):
            raise ValueError(f"Unreviewed share action for {ticker}")
        file = f"{ticker.lower()}-batch-hist.json"
        quotes = TRACK["nasdaq_closes"](raw[file], ticker)
        if (min(quotes), max(quotes), len(quotes)) != ("2020-11-27", end, 1152):
            raise ValueError(f"Daily market coverage differs for {ticker}")
        original_quotes = SHARED["quote_rows"]([r for r in original["closes"] if r["act_symbol"] == original_ticker], "date")
        overlap = {day: value for (_, day), value in original_quotes.items() if day in quotes}
        if secondary_close := spec.get("supplementalCloseTable"):
            data = raw[secondary_close]
            title = f"<title>{ticker} Historical Prices | ChartExchange</title>".encode()
            if title not in data:
                raise ValueError(f"Independent historical prices identify a different ticker from {ticker}")
            table = TRACK["REPLAY"]["table"](data)
            for day in (forecast, end):
                matches = [row for row in table if len(row) == 8 and row[0] == day]
                if len(matches) != 1 or int(matches[0][6].replace(",", "")) <= 0:
                    raise ValueError(f"Missing independent terminal close for {ticker} on {day}")
                independent = Decimal(matches[0][4].replace(",", ""))
                if day in overlap and overlap[day] != independent:
                    raise ValueError(f"Archive and independent terminal prices disagree for {ticker} on {day}")
                overlap[day] = independent
        if len(overlap) < 4 or any(quotes[day] != value for day, value in overlap.items()):
            raise ValueError(f"Quote basis disagrees for {ticker}")
        isin = sid.removeprefix("ISIN:")
        if filed_identity:
            mark = SPLIT["DIVIDENDS"]["REPLAY"]["terminal_13f"](raw, isin[2:-1], filed_identity, forecast)
        else:
            mark = SHARED["terminal_nport"](fund, forecast, {isin})[isin]
        fill = row["fromExecution"]["entry"]
        if (abs(mark - quotes[forecast]) > CENT or fill["session"] != entry
                or Decimal(str(fill["close"])) != original_quotes[(original_ticker, entry)]):
            raise ValueError(f"Filed terminal class mark or entry differs for {ticker}")
        actions, trace = verify_cash(original_ticker, ticker, spec, raw, original["dividends"], quotes, plan["sources"],
                                     evidence["marketSource"], first, end)

        def path(start, stop):
            return {"status": "filled", "entry": start, "actions": actions,
                    "endQuotes": {sid: quoted(stop, quotes[stop], plan["sources"][file]["source"])}}

        row.update({"reason": None, "terminalClassCorroborated": True, "fromDecision": path(
            quoted(first, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), forecast),
            "fromExecution": path(fill, end)})
        positions[original_ticker] = {"securityId": sid, "marketTicker": ticker,
                                      "crossCheckedCloses": sorted(overlap), **trace}
    return positions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "continuing-cash-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "split-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Continuing cash supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    market_revision = policy["decisionQuote"]["revision"]
    anchors = {r["securityId"]: r for r in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "splits", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), market_revision))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    xml, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(xml, evidence["terminalHoldingsSha256"])
    positions = add_paths(plan, raw, original, fund, evidence, anchors, dates)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["continuingCashWealthSupplement"] = provenance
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
    report, previous = json.loads(score), read_archive(prior["archives"]["score"])
    before = {r["securityId"]: r for r in previous["rows"]}
    after = {r["securityId"]: r for r in report["rows"]}
    if after.keys() != before.keys() or {sid for sid in after if after[sid] != before[sid]} != {r["securityId"] for r in positions.values()}:
        raise ValueError("The supplement changed another holding")
    if any(s != previous["strategies"][name] for name, s in report["strategies"].items() if name != "eligible-equal-weight"):
        raise ValueError("The original ranked strategies were revised")
    for position in positions.values():
        row = after[position["securityId"]]
        if any(row[k]["status"] != "observed" for k in ("fromExecution", "fromDecision")):
            raise ValueError("Expected observed wealth at both horizons")
        position["executionNetGrowth"] = row["fromExecution"]["net"]
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"],
               "materialMarginPctPoints": policy["wealth"]["materialDifferenceAnnualizedPctPoints"],
               "supplement": provenance, "coverage": report["coverage"], "positions": positions, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
