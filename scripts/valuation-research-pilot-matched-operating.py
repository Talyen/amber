"""Recover the two continuing stocks needed for the common operating roster."""

import argparse
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess

REPLAY = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-replacements.py"))
PILOT, SHARED, DIVIDENDS, TRACK = (REPLAY[k] for k in ("PILOT", "SHARED", "DIVIDENDS", "TRACK"))
checked, checksum, archive, read_archive, quoted = (
    REPLAY[k] for k in ("checked", "checksum", "archive", "read_archive", "quoted"))


def payout_schedule(raw):
    pdf = subprocess.check_output(["pdftotext", "-layout", "-", "-"], input=raw["bmy-dividends.pdf"]).decode()
    if "BRISTOL-MYERS SQUIBB COMPANY" not in pdf or "PAYABLE DATE" not in pdf or "RECORD DATE" not in pdf:
        raise ValueError("Unexpected Bristol Myers Squibb dividend schedule")
    rows = re.findall(r"^[ \t]*(?:20\d\d[ \t]+)?(\d\d/\d\d/\d\d)\s+(\d\d/\d\d/\d\d)\s+"
                      r"\$(\d+\.\d{3})[ \t]+--[ \t]+--", pdf, re.MULTILINE)
    rows = [(datetime.strptime(p, "%m/%d/%y").date().isoformat(),
             datetime.strptime(r, "%m/%d/%y").date().isoformat(), Decimal(a)) for p, r, a in rows]
    schedule = {paid: (record, amount) for paid, record, amount in rows}
    if len(rows) != len(schedule):
        raise ValueError("Duplicate published payment date")
    return schedule


def dividends(plan, raw, original, closes, first, last):
    sources = plan["sources"]
    terms = payout_schedule(raw)
    facts = json.loads(raw["bmy-facts.json"], parse_float=Decimal)
    if facts["cik"] != 14272:
        raise ValueError("SEC facts are from another issuer")
    filed = facts["facts"]["us-gaap"]["CommonStockDividendsPerShareDeclared"]["units"]["USD/shares"]
    for payment, revision in plan["dividendScheduleCorrections"].items():
        amount = Decimal(revision["amount"])
        original_record = revision["publishedRecord"]
        expected = None if original_record is None else (original_record, amount)
        if terms.get(payment) != expected or not any(row["accn"] == revision["accession"] and
                row.get("start") == revision["quarterStart"] and row["end"] == revision["quarterEnd"] and
                row["val"] == amount for row in filed):
            raise ValueError(f"Issuer correction on {payment} requires review")
        terms[payment] = revision["record"], amount
    cash = {}
    corroborated, payment_sources = set(), {}
    chart = raw["bmy-chartexchange-dividends.htm"]
    for row in TRACK["REPLAY"]["table"](chart):
        if len(row) != 5 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", row[0]) or not row[1].startswith("$"):
            continue
        day, value, _, record, paid = row
        if not first < day <= last:
            continue
        amount = TRACK["usd"](value)
        if (terms.get(paid) != (record, amount) or day in cash or paid in corroborated or
                not 0 <= (date.fromisoformat(record) - date.fromisoformat(day)).days <= 4):
            raise ValueError(f"Issuer and market schedule differ at {day}")
        cash[day] = amount
        corroborated.add(paid)
        correction = plan["dividendScheduleCorrections"].get(paid)
        payment_sources[day] = correction["declaration"] if correction else sources["bmy-dividends.pdf"]["source"]
    fallback = plan["missingMarketDividend"]
    day, paid = fallback["exDate"], fallback["payment"]
    record, amount = terms[paid]
    display, = [row for row in TRACK["REPLAY"]["table"](raw["bmy-digrin.htm"]) if len(row) == 5 and row[0] == day]
    if day in cash or paid in corroborated or display[1] != paid or Decimal(display[2].removesuffix(" USD")) != amount:
        raise ValueError("The published fallback dividend no longer reconciles")
    if not first < day <= last or not 0 <= (date.fromisoformat(record) - date.fromisoformat(day)).days <= 4:
        raise ValueError("The fallback payout is outside the expected sessions")
    cash[day] = amount
    corroborated.add(paid)
    payment_sources[day] = sources["bmy-dividends.pdf"]["source"]
    if len(cash) != plan["dividendCount"] or not all(paid in corroborated for paid, (record, _) in terms.items() if first < record <= last):
        raise ValueError("The quarterly payment schedule is incomplete")

    archived = {r["ex_date"]: Decimal(r["amount"]) for r in original["dividends"] if r["act_symbol"] == "BMY"}
    quotes = SHARED["quote_rows"](original["dividends"], "ex_date")
    secondary, secondary_cash = REPLAY["original_dividends"](raw["bmy-digrin.htm"], {"ticker": "BMY"})
    if ({d: a for d, a in secondary_cash.items() if first < d <= last} != cash or
            cash.keys() - archived.keys() != plan["missingArchiveExDates"].keys() or
            any(cash.get(day) != amount for day, amount in archived.items())):
        raise ValueError("The market cash inventories disagree")
    verified, origins, disputes = {}, {}, {}
    for day in sorted(cash):
        archived_quote = quotes.get(("BMY", day))
        nasdaq = closes.get(day)
        if day in archived:
            if archived_quote is None or (nasdaq if nasdaq is not None else secondary.get(day)) != archived_quote:
                raise ValueError(f"Ex-date close differs from original market archive on {day}")
            verified[day] = archived_quote
            origins[day] = plan["marketSource"]
        else:
            spec = plan["missingArchiveExDates"][day]
            if nasdaq is None or nasdaq != Decimal(spec["close"]):
                raise ValueError(f"Uncorroborated recovered Nasdaq close on {day}")
            if spec.get("filing"):
                DIVIDENDS["confirm_filing"](raw, {"file": spec["filing"], "pattern": spec["pattern"]})
            elif nasdaq != secondary.get(day):
                raise ValueError(f"Secondary market did not corroborate the recovered close on {day}")
            verified[day] = nasdaq
            origins[day] = sources["bmy-nasdaq.json"]["source"]
        if secondary.get(day) != verified[day]:
            disputes[day] = str(secondary[day])
    if disputes != plan["rejectedSecondaryCloses"]:
        raise ValueError("The secondary ex-date price disputes have changed")
    return REPLAY["cash_actions"](plan["positions"]["BMY"]["securityId"], cash, verified, payment_sources.__getitem__, origins)


def reconcile(plan, raw, original, evidence, anchors, market, dates):
    first, entry, forecast_end, end = dates
    xml, = market.glob(f"{forecast_end}-spy-*.xml")
    nport = checked(xml, evidence["terminalHoldingsSha256"])
    original_closes = SHARED["quote_rows"](original["closes"], "date")
    rows = {row["securityId"]: row for row in evidence["rows"]}
    result, sessions = {}, None
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        anchor, row = anchors[sid], rows[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Frozen position differs for {ticker}")
        if any(item["act_symbol"] == ticker for item in original["splits"]):
            raise ValueError(f"Unexpected split for {ticker}")
        for pattern in spec["filingPatterns"]:
            DIVIDENDS["confirm_filing"](raw, {"file": spec["filing"], "pattern": pattern})
        closes = TRACK["nasdaq_closes"](raw[f"{ticker.lower()}-nasdaq.json"], ticker)
        independent = REPLAY["archived_closes"](raw[f"{ticker.lower()}-cx.htm"])
        if (min(closes), max(closes), len(closes)) != (plan["firstNasdaqSession"], end, plan["nasdaqSessions"]):
            raise ValueError(f"Unexpected historical quote coverage for {ticker}")
        if sessions is not None and closes.keys() != sessions:
            raise ValueError("NYSE share histories do not have the same trading sessions")
        sessions = closes.keys()
        for day in (forecast_end, end):
            if not independent[day] == closes[day] == original_closes[(ticker, day)]:
                raise ValueError(f"Unreconciled terminal close for {ticker} on {day}")
        isin = sid.removeprefix("ISIN:")
        mark = SHARED["terminal_nport"](nport, forecast_end, {isin})[isin]
        if abs(mark - closes[forecast_end]) > Decimal(".01"):
            raise ValueError(f"Filed terminal mark differs for {ticker}")
        fill = row["fromExecution"]["entry"]
        if fill["session"] != entry or Decimal(str(fill["close"])) != original_closes[(ticker, entry)]:
            raise ValueError(f"Fill differs from frozen quote for {ticker}")
        actions = []
        if ticker == "BMY":
            actions = dividends({**plan, "marketSource": evidence["marketSource"]}, raw, original, closes, first, end)
        elif any(record["act_symbol"] == ticker for record in original["dividends"]):
            raise ValueError(f"Dividend unexpectedly present for {ticker}")

        def path(start_quote, stop):
            return {"status": "filled", "entry": start_quote, "actions": actions,
                    "endQuotes": {sid: quoted(stop, closes[stop], plan["sources"][f"{ticker.lower()}-nasdaq.json"]["source"])}}

        row.update({"terminalClassCorroborated": True, "reason": None,
                    "fromDecision": path(quoted(first, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), forecast_end),
                    "fromExecution": path(fill, end)})
        result[ticker] = {"securityId": sid, "regularCashPayments": len(actions), "entryClose": fill["close"],
                          "forecastExitClose": str(closes[forecast_end]), "portfolioExitClose": str(closes[end])}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "matched-operating-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "ranked-portfolio-bounds-receipt.json", plan["priorReceiptSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Matched-roster supplement belongs to another decision")
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, expected in evidence["marketArtifacts"].items():
        original[name.split("-")[0]].extend(SHARED["dolt_rows"](
            checked(args.market / name, expected), policy["decisionQuote"]["revision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    positions = reconcile(plan, raw, original, evidence, anchors, args.market, dates)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["matchedOperatingSupplement"] = provenance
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
    changed = {row["securityId"] for row in positions.values()}
    before = {row["securityId"]: row for row in previous["rows"]}
    after = {row["securityId"]: row for row in report["rows"]}
    if before.keys() != after.keys() or {sid for sid in after if before[sid] != after[sid]} != changed:
        raise ValueError("The supplement changed another holding")
    for position in positions.values():
        row = after[position["securityId"]]
        if any(row[key]["status"] != "observed" for key in ("fromDecision", "fromExecution")):
            raise ValueError("Expected two observed wealth paths for the reconciled class")
        position.update({"grossDecisionGrowth": row["fromDecision"]["gross"], "netExecutionGrowth": row["fromExecution"]["net"]})
    if any(strategy != previous["strategies"][name] for name, strategy in report["strategies"].items()
            if name != "eligible-equal-weight"):
        raise ValueError("The new holdings should only affect the broad equal-weight portfolio")
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "materialMarginPctPoints": policy["wealth"]["materialDifferenceAnnualizedPctPoints"],
               "coverage": report["coverage"], "positions": positions,
               "sourceObjects": refs, "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
