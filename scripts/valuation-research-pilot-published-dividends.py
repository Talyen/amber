"""Replay ordinary common-share cash using issuer payment histories and corroborated ex-dates."""

import argparse
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess

TERMINAL = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-terminal-continuity.py"))
ORDINARY, EVENTS, PILOT, SHARED, checked, checksum, archive, read_archive, quoted = (
    TERMINAL[k] for k in ("ORDINARY", "EVENTS", "PILOT", "SHARED", "checked", "checksum", "archive", "read_archive", "quoted")
)


def exchange_distributions(raw, sources, file, ticker, first, end):
    rows = ORDINARY["exchange_calendar"](raw, sources, file, ticker) or []
    cash = {}
    for row in rows:
        day = datetime.strptime(row["exOrEffDate"], "%m/%d/%Y").date().isoformat()
        if not first < day <= end:
            continue
        if day in cash or row["type"] != "Cash" or row["currency"] != "USD":
            raise ValueError(f"Unexpected exchange payout on {ticker} {day}")
        paid = datetime.strptime(row["paymentDate"], "%m/%d/%Y").date().isoformat()
        cash[day] = (Decimal(row["amount"].removeprefix("$")), paid)
    return cash


def issuer_table_cash(spec, raw, sources, ticker, payments, first, end):
    file = spec["issuerTable"]
    doc = json.loads(raw[file])
    if (doc["source"], doc["ticker"], doc["capturedFormat"]) != (
            sources[file]["source"], ticker, "issuer-page-calendar-rendered-factual-cells"):
        raise ValueError(f"Wrong issuer dividend-history capture for {ticker}")
    if len({row["line"] for row in doc["payments"]}) != len(doc["payments"]):
        raise ValueError(f"Duplicate issuer source location for {ticker}")
    by_paid = defaultdict(list)
    for day, (_, paid) in payments.items():
        by_paid[paid].append(day)
    observed = {}
    date_corrections = {}
    for row in doc["payments"]:
        printed, amount, paid, record = row["ex"], Decimal(row["amount"]), row["paid"], row["record"]
        if printed:
            day = spec.get("issuerExCorrections", {}).get(printed, printed)
            if day != printed:
                date_corrections[printed] = day
        else:
            candidates = [day for day in by_paid[paid] if payments[day][0] == amount]
            if len(candidates) != 1:
                raise ValueError(f"Issuer payment date has {len(candidates)} market matches for {ticker}: {paid}")
            day, = candidates
        if not first < day <= end or day in observed or not day <= record <= paid or amount <= 0:
            raise ValueError(f"Invalid actual dividend terms for {ticker} on {day}")
        if row["declared"] and row["declared"] > day:
            raise ValueError(f"The recorded declaration follows the ex-date for {ticker} on {day}")
        if not 0 <= (date.fromisoformat(record) - date.fromisoformat(day)).days <= 6:
            raise ValueError(f"Issuer record and market ex-date do not align for {ticker} on {day}")
        observed[day] = (amount, paid, file)
    for day, proof in spec.get("supplementalDeclarations", {}).items():
        ORDINARY["verify_terms"](raw, proof)
        if day in observed or not first < day <= end:
            raise ValueError(f"Duplicate or untimely supplemental issuer dividend for {ticker}")
        observed[day] = (Decimal(proof["amount"]), proof["paid"], proof["file"])
    if date_corrections != spec.get("issuerExCorrections", {}):
        raise ValueError(f"The issuer date correction inventory differs for {ticker}")
    return observed


def filed_cash(spec, raw, ticker, payments, first, end):
    observed = {}
    for period in spec.get("filedRecordPeriods", []):
        ORDINARY["verify_terms"](raw, period)
        amount = Decimal(period["amount"])
        for record in period["recordDates"]:
            record_day = date.fromisoformat(record)
            matches = [(day, paid) for day, (quoted_amount, paid) in payments.items()
                       if quoted_amount == amount and 0 <= (record_day - date.fromisoformat(day)).days <= 6 and record <= paid]
            if len(matches) != 1:
                raise ValueError(f"Filed record date has {len(matches)} market matches for {ticker}: {record}")
            (day, paid), = matches
            if day in observed or not first < day <= end:
                raise ValueError(f"Duplicate or out-of-window filed record date for {ticker} on {day}")
            observed[day] = (amount, paid, period["file"])
    for period in spec.get("filedRegularRates", []):
        ORDINARY["verify_terms"](raw, period)
        amount, vendor = Decimal(period["amount"]), Decimal(period["vendorAmount"])
        expected = [day for day in payments if first < day <= end and period["from"] <= day <= period["through"]]
        if (len(expected) != period["cashCount"] or abs(vendor - amount) > Decimal(".00005")
                or any(payments[day][0] != vendor or day in observed for day in expected)):
            raise ValueError(f"Filed recurring cash rate or market calendar disagrees for {ticker} in {period['from']}")
        observed.update({day: (amount, payments[day][1], period["file"]) for day in expected})
    return observed


def issuer_cash(spec, raw, sources, ticker, payments, first, end):
    if "issuerTable" in spec:
        observed = issuer_table_cash(spec, raw, sources, ticker, payments, first, end)
    else:
        observed = filed_cash(spec, raw, ticker, payments, first, end)
    used_overrides = set()
    for day, (amount, paid, _) in observed.items():
        if override := spec.get("vendorCashOverrides", {}).get(day):
            original_day = override["vendorDate"]
            if payments.get(original_day) != (Decimal(override["vendorAmount"]), override["vendorPaid"]):
                raise ValueError(f"The original dividend discrepancy changed for {ticker} on {day}")
            used_overrides.add(original_day)
        elif payments.get(day) != (amount, paid):
            raise ValueError(f"The issuer and market dividend disagree for {ticker} on {day}")
    duplicate_days = spec.get("discardedVendorDuplicates", {})
    for candidate, retained in duplicate_days.items():
        if candidate in observed or retained not in observed or payments.get(candidate) != observed[retained][:2]:
            raise ValueError(f"Unverified duplicate dividend for {ticker} on {candidate}")
    expected_dates = (observed.keys() - spec.get("vendorCashOverrides", {}).keys()) | used_overrides | duplicate_days.keys()
    if {d for d in payments if first < d <= end} != expected_dates:
        raise ValueError(f"Unreviewed market cash date for {ticker}")
    exchange = {}
    if exchange_file := spec.get("exchangeCalendar"):
        exchange = exchange_distributions(raw, sources, exchange_file, ticker, first, end)
        if set(exchange) != set(spec["expectedExchangeSessions"]) or any(observed.get(day, ())[:2] != v for day, v in exchange.items()):
            raise ValueError(f"Exchange and issuer payouts differ for {ticker}")
    return observed, exchange


def add_path(ticker, spec, raw, sources, original, fund, row, anchor, market_source, dates):
    first, entry, forecast, end = dates
    sid, key = spec["securityId"], ticker.lower()
    if (anchor["ticker"], anchor["issuerId"], row["reason"], row["terminalClassCorroborated"]) != (
            ticker, spec["issuerId"], "corporate-action-chain-unreviewed", True):
        raise ValueError(f"Wrong original position or terminal class for {ticker}")
    if any(item["act_symbol"] == ticker for item in original["splits"]):
        raise ValueError(f"Unreviewed share event for {ticker}")
    for proof in spec.get("terms", []):
        ORDINARY["verify_terms"](raw, proof)
    fill, decision, archived_closes = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    price_file = f"{key}-batch-hist.json"
    quotes = ORDINARY["TRACK"]["nasdaq_closes"](raw[price_file], ticker)
    overlap = {day for _, day in archived_closes if day in quotes}
    if (min(quotes), max(quotes), len(quotes)) != ("2020-11-27", end, 1152) or not {forecast, end} <= overlap or len(overlap) < 4:
        raise ValueError(f"Missing price coverage or nominal close anchors for {ticker}")
    if any(archived_closes[(ticker, day)] != quotes[day] for day in overlap):
        raise ValueError(f"Original market quotes differ for {ticker}")
    isin = sid.removeprefix("ISIN:")
    terminal = SHARED["terminal_nport"](fund, forecast, {isin})[isin]
    if abs(terminal - quotes[forecast]) > Decimal(".01"):
        raise ValueError(f"Dated terminal common share mark differs for {ticker}")
    payouts, secondary, cross = ORDINARY["REGULAR"]["source_tables"](raw, ticker, spec.get("vendorOptions", {}))
    observed, exchange = issuer_cash(spec, raw, sources, ticker, payouts, first, end)
    archived_rows = [item for item in original["dividends"] if item["act_symbol"] == ticker]
    archived = {item["ex_date"]: Decimal(item["amount"]) for item in archived_rows}
    if (len(archived_rows) != len(archived) or len(observed) != spec["cashCount"]
            or sorted(observed.keys() - archived.keys()) != spec.get("addedExDates", [])
            or sorted(archived.keys() - observed.keys()) != spec.get("removedExDates", [])):
        raise ValueError(f"Corporate-action coverage differs for {ticker}")
    original_marks = SHARED["quote_rows"](archived_rows, "ex_date")
    amounts, quotes_at_cash, price_sources, acquired = {}, {}, {}, {}
    corrections = {}
    for day, (amount, paid, _) in sorted(observed.items()):
        old = archived.get(day)
        if old is not None and amount != old:
            if abs(amount - old) > Decimal(".0005"):
                raise ValueError(f"The original and issuer amounts disagree beyond nominal precision for {ticker} {day}")
            corrections[day] = {"archive": str(old), "issuer": str(amount)}
        mark = original_marks.get((ticker, day))
        corroboration = quotes.get(day) or secondary.get(day)
        if mark is not None:
            if mark != corroboration:
                raise ValueError(f"The original ex-date quote disagrees for {ticker} on {day}")
            price_sources[day] = market_source
        else:
            independently_listed = day in cross and cross[day][:2] == (amount, paid) and cross[day][3] == corroboration
            if day not in quotes or not (independently_listed or secondary.get(day) == corroboration):
                raise ValueError(f"Independent ex-date quote missing for {ticker} on {day}")
            mark = corroboration
            acquired[day] = str(mark)
            price_sources[day] = sources[price_file]["source"]
        amounts[day], quotes_at_cash[day] = amount, mark
    if corrections != spec.get("archiveNominalCorrections", {}):
        raise ValueError(f"Unregistered nominal payout change for {ticker}")
    actions = ORDINARY["cash_actions"](sid, amounts, quotes_at_cash,
                                       lambda day: sources[observed[day][2]]["source"], price_sources)

    def path(start, stop):
        return {"status": "filled", "entry": start, "actions": actions,
                "endQuotes": {sid: quoted(stop, quotes[stop], sources[price_file]["source"])}}

    row.update({"reason": None, "fromDecision": path(decision, forecast), "fromExecution": path(fill, end)})
    return {"securityId": sid, "payouts": [{"ex": day, "amount": str(amount), "paid": paid, "sourceFile": file}
            for day, (amount, paid, file) in sorted(observed.items())], "exchangeCrossCheckedDates": sorted(exchange),
            "addedExDates": spec.get("addedExDates", []), "removedExDates": spec.get("removedExDates", []),
            "issuerExCorrections": spec.get("issuerExCorrections", {}), "nominalCorrections": corrections,
            "discardedVendorDuplicates": spec.get("discardedVendorDuplicates", {}),
            "acquiredExDateCloses": acquired, "quotedCoverageAnchors": sorted(overlap)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registered = (PILOT / "published-dividends-registration.json").read_bytes()
    plan = json.loads(registered)
    prior = json.loads(checked(PILOT / "alexion-settlement-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Published cash histories belong to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "splits", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), policy["decisionQuote"]["revision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    document, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(document, evidence["terminalHoldingsSha256"])
    rows = {r["securityId"]: r for r in evidence["rows"]}
    positions = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        positions[ticker] = add_path(ticker, spec, raw, plan["sources"], original, fund, rows[sid], anchors[sid],
                                     evidence["marketSource"], dates)
    provenance = {"registrationSha256": checksum(registered), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["publishedDividendSupplement"] = provenance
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
