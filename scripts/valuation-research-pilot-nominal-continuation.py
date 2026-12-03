"""Find original-share wealth when published dates or price bases have shifted."""

import argparse
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import runpy
import subprocess

CALENDAR = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-dividend-calendar.py"))
ORDINARY, EVENTS, PILOT, SHARED, TERMINAL, checked, checksum, archive, read_archive, quoted = (
    CALENDAR[k] for k in ("ORDINARY", "EVENTS", "PILOT", "SHARED", "TERMINAL", "checked", "checksum",
                          "archive", "read_archive", "quoted")
)
CONTINUITY = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-continuity-actions.py"))
REGULAR, TRACK, PUBLISHED, verify_terms = (CALENDAR[k] for k in ("REGULAR", "TRACK", "PUBLISHED", "verify_terms"))
CENT = Decimal(".01")


def reconcile_cash(raw, sources, ticker, spec, dates):
    first, end = dates
    prefix = ticker.lower()
    names = (f"{prefix}-batch-digrin.htm", f"{prefix}-batch-crosscheck.htm")
    market, marks, cross = REGULAR["source_tables"]({n: raw[n] for n in names if n in raw}, ticker, {})
    payments = {day: terms for day, terms in market.items() if first < day <= end}
    for day, rejected in spec.get("rejectedMarketDividends", {}).items():
        verify_terms(raw, rejected)
        if payments.pop(day) != (Decimal(rejected["amount"]), rejected["paid"]):
            raise ValueError(f"The rejected market dividend has changed for {ticker} on {day}")
    for printed, actual in spec.get("marketDateCorrections", {}).items():
        if actual in payments:
            raise ValueError(f"Duplicate corrected dividend date for {ticker} on {actual}")
        payments[actual] = payments.pop(printed)
        marks.pop(printed, None)

    for day, declared in spec.get("omittedMarketDividends", {}).items():
        if day in payments or not first < day <= end:
            raise ValueError(f"The missing market dividend inventory differs for {ticker}")
        payments[day] = Decimal(declared["amount"]), declared["paid"]

    exchange = {}
    if file := spec.get("exchangeCalendar"):
        exchange = PUBLISHED["exchange_distributions"](raw, sources, file, ticker, first, end)
        if exchange != payments:
            raise ValueError(f"Exchange and reconstructed dividend schedules differ for {ticker}")
    proof_spec = {**spec, "cashProofs": {**spec.get("cashProofs", {}), **spec.get("omittedMarketDividends", {})}}
    proofs = {}
    if file := spec.get("facts"):
        content = raw[file]
        data = json.loads(content)
        if str(data["cik"]).zfill(10) != spec["issuerId"]:
            raise ValueError(f"Wrong Company Facts issuer for {ticker}")
        if isinstance(data["cik"], str):
            data["cik"] = int(data["cik"])
            content = json.dumps(data).encode()
        proofs.update({day: {"file": file, **terms} for day, terms in
                       REGULAR["filed_cash"](content, spec, payments, cross).items()})
    for day, declaration in proof_spec["cashProofs"].items():
        verify_terms(raw, declaration)
        if payments[day] != (Decimal(declaration["amount"]), declaration["paid"]):
            raise ValueError(f"Filed payment terms disagree for {ticker} on {day}")
        proofs[day] = {"file": declaration["file"]}

    if exchange and spec.get("allowExchangeOnly"):
        for day in exchange:
            proofs.setdefault(day, {"file": spec["exchangeCalendar"]})
    if len(payments) != spec["cashCount"] or proofs.keys() != payments.keys():
        raise ValueError(f"Missing or unsupported cash for {ticker}: {sorted(payments.keys() - proofs.keys())}")
    return payments, proofs, marks, cross


def nominal_quotes(ticker, spec, raw, dates, trade_marks, cash_marks, nominal_days):
    forecast, end = dates
    quotes = TRACK["nasdaq_closes"](raw[f"{ticker.lower()}-batch-hist.json"], ticker)
    if (min(quotes), max(quotes), len(quotes)) != ("2020-11-27", end, 1152):
        raise ValueError(f"Unexpected listing-window coverage for {ticker}")
    pairs = {day: (price, quotes[day]) for (_, day), price in (trade_marks | cash_marks).items() if day in quotes}
    if not {forecast, end} <= pairs.keys() or len(pairs) < 4:
        raise ValueError(f"Missing independent horizon anchors for {ticker}")
    basis = None
    if event := spec.get("laterPriceAdjustment"):
        verify_terms(raw, event)
        if not end < event["date"] or len(pairs) < event["minAnchors"]:
            raise ValueError(f"Wrong later price adjustment window for {ticker}")
        basis = CONTINUITY["corroborate_basis"](ticker, pairs, event["priceRatioInterval"])
        # The four-decimal quote contributes its own rounding interval.
        half_tick = CONTINUITY["PRICE_ROUNDING"]
        low, high = (Decimal(basis[key]) for key in ("lower", "upper"))
        nominal = {}
        for day in sorted(nominal_days & quotes.keys()):
            price = quotes[day]
            a = ((price - half_tick) * low).quantize(CENT, rounding=ROUND_HALF_UP)
            b = ((price + half_tick) * high).quantize(CENT, rounding=ROUND_HALF_UP)
            if a != b:
                raise ValueError(f"Rebased quote is ambiguous for {ticker} on {day}")
            nominal[day] = a
        quotes = nominal
    else:
        CONTINUITY["corroborate_basis"](ticker, pairs, None)
    return quotes, basis


def resolve(ticker, spec, raw, sources, original, fund, evidence, anchors, market_source, dates):
    first, entry, forecast, end = dates
    sid = spec["securityId"]
    row, anchor = evidence[sid], anchors[sid]
    if (anchor["ticker"], anchor["issuerId"], row["reason"], row["terminalClassCorroborated"]) != (
            ticker, spec["issuerId"], "corporate-action-chain-unreviewed", True) or row.get("documentedBounds"):
        raise ValueError(f"Wrong unresolved listing for {ticker}")
    if any(row["act_symbol"] == ticker for row in original["splits"]):
        raise ValueError(f"Unreviewed split found during the holding window for {ticker}")
    for proof in spec.get("terms", []):
        verify_terms(raw, proof)
    fill, decision, trade_marks = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    old_rows = [row for row in original["dividends"] if row["act_symbol"] == ticker]
    payments, proof, marks, cross = reconcile_cash(raw, sources, ticker, spec, (first, end))
    cash_marks = SHARED["quote_rows"](old_rows, "ex_date")
    quotes, basis = nominal_quotes(ticker, spec, raw, (forecast, end), trade_marks, cash_marks,
                                   payments.keys() | {forecast, end})
    isin = sid.removeprefix("ISIN:")
    official = SHARED["terminal_nport"](fund, forecast, {isin})[isin]
    if abs(official - quotes[forecast]) > CENT:
        raise ValueError(f"New nominal price basis does not match the filed terminal mark for {ticker}")
    for day in spec.get("archiveOnlyCloses", []):
        if day in quotes or day in marks or (ticker, day) not in cash_marks:
            raise ValueError(f"The original-only price inventory differs for {ticker} on {day}")
        marks[day] = cash_marks[ticker, day]
    amounts, cash_closes, price_sources, recovered, nominal = CALENDAR["reinvestment_prices"](
        raw, sources, ticker, spec, quotes, old_rows, payments, marks, cross, market_source)
    actions = ORDINARY["cash_actions"](sid, amounts, cash_closes,
                                       lambda day: sources[proof[day]["file"]]["source"], price_sources)
    source = market_source if basis else sources[f"{ticker.lower()}-batch-hist.json"]["source"]

    def path(start, stop):
        return {"status": "filled", "entry": start, "actions": actions,
                "endQuotes": {sid: quoted(stop, quotes[stop], source)}}

    row.update({"reason": None, "fromDecision": path(decision, forecast), "fromExecution": path(fill, end)})
    return {"securityId": sid, "cashFilings": proof, "cashCount": len(payments), "nominalCorrections": nominal,
            "marketDateCorrections": spec.get("marketDateCorrections", {}), "recoveredCloses": recovered,
            "rejectedMarketDividends": spec.get("rejectedMarketDividends", {}),
            "archiveOnlyCloses": spec.get("archiveOnlyCloses", []), "priceBasis": basis}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "nominal-continuation-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "dividend-calendar-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Nominal continuations belong to another decision")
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
    positions = {ticker: resolve(ticker, spec, raw, plan["sources"], original, fund, rows, anchors, evidence["marketSource"], dates)
                 for ticker, spec in plan["positions"].items()}
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["nominalContinuationSupplement"] = provenance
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
