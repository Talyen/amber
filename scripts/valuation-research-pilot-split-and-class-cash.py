"""Replay the Rollins split and Brown-Forman Class B shareholder cash."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import re
import runpy
import subprocess
from urllib.parse import parse_qs, urlparse

BASE = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-terminal-cash.py"))
PILOT, TERMINAL, CALENDAR, REGULAR, SHARED, EVENTS, ORDINARY = (
    BASE[key] for key in ("PILOT", "TERMINAL", "CALENDAR", "REGULAR", "SHARED", "EVENTS", "ORDINARY")
)
archive, checked, checksum, quoted, read_archive, verify_terms = (
    BASE[key] for key in ("archive", "checked", "checksum", "quoted", "read_archive", "verify_terms")
)
TRACK = BASE["BASE"]["TRACK"]
DIVIDENDS = REGULAR["DIVIDENDS"]
filing_text = ORDINARY["filing_text"]
CENT = Decimal(".01")
PUBLISHED_DATE = r"[A-Z][a-z]+ \d{1,2}, 20\d{2}"
FILED_PAYOUT = re.compile(
    rf"({PUBLISHED_DATE}) ({PUBLISHED_DATE}) ({PUBLISHED_DATE}) \$([01]\.\d{{4}})(?=\W)")
SECONDARY_PAYMENT = re.compile(r'\{dt:"([\d-]+)",amt:"\$([\d.]+)",dec:"[^"]+",record:"([\d-]+)",pay:"([\d-]+)"\}')


def price_and_action_series(raw, sources, spec):
    name = spec["history"]
    location = urlparse(sources[name]["source"])
    chart = json.loads(raw[name], parse_float=Decimal)["chart"]
    result, = chart["result"]
    meta = result["meta"]
    symbol = spec["vendorSymbol"]
    if (location.scheme, location.hostname, location.path,
        parse_qs(location.query).get("interval"), meta["symbol"], meta["currency"], meta["exchangeName"],
        meta["dataGranularity"], meta["exchangeTimezoneName"], chart["error"]) != (
            "https", "query1.finance.yahoo.com", f"/v8/finance/chart/{symbol}", ["1d"], symbol,
            "USD", "NYQ", "1d", "America/New_York", None):
        raise ValueError(f"Unexpected market series for {symbol}")
    events = result["events"]
    stamp_date = DIVIDENDS["study_date"]
    split = spec.get("split")
    actual_splits = [(stamp_date(item["date"]), item["numerator"], item["denominator"])
                     for item in events.get("splits", {}).values()]
    expected = [(split["session"], split["numerator"], split["denominator"])] if split else []
    if set(events) - {"dividends", "splits"} or actual_splits != expected:
        raise ValueError(f"The split inventory has changed for {symbol}")
    ratio = Decimal(split["numerator"]) / split["denominator"] if split else Decimal(1)
    days = [stamp_date(ts) for ts in result["timestamp"]]
    quote, = result["indicators"]["quote"]
    if (len(days) != len(set(days)) or len(days) != len(quote["close"]) or len(days) != len(quote["volume"])
            or [len(days), min(days), max(days)] != spec["marketCoverage"]):
        raise ValueError(f"The registered quote coverage has changed for {symbol}")
    prices = {
        day: (price * (ratio if split and day < split["session"] else 1)).quantize(CENT)
        for day, price, volume in zip(days, quote["close"], quote["volume"])
        if price is not None and price > 0 and volume is not None and volume > 0
    }
    dividends = {stamp_date(row["date"]): Decimal(row["amount"]) for row in events["dividends"].values()}
    if len(dividends) != len(events["dividends"]) or any(amount <= 0 for amount in dividends.values()):
        raise ValueError(f"Invalid market dividend series for {symbol}")
    return prices, dividends, ratio


def brown_forman_cash(raw, spec, market_dividends, prices, first, end):
    schedule, proofs = {}, {}
    by_record = {}
    for file in spec["cashTables"]:
        text = filing_text(raw[file], file)
        if "Class A and Class B common stock" not in text:
            raise ValueError(f"Missing share-class evidence in {file}")
        for declared, record, paid, amount in FILED_PAYOUT.findall(text):
            declared, record, paid = [datetime.strptime(day, "%B %d, %Y").date().isoformat()
                                      for day in (declared, record, paid)]
            terms = (Decimal(amount), paid)
            if not declared <= record <= paid or (record in by_record and by_record[record][0] != terms):
                raise ValueError(f"Inconsistent class payout table in {file}")
            by_record.setdefault(record, (terms, file, declared))
    for record, terms in spec["narrativePayouts"].items():
        verify_terms(raw, terms)
        if record in by_record:
            raise ValueError(f"Duplicate class record date {record}")
        by_record[record] = ((Decimal(terms["amount"]), terms["paid"]), terms["file"], terms["declared"])

    sessions = sorted(prices)
    previous = dict(zip(sessions[1:], sessions))
    for record, (terms, file, declared) in by_record.items():
        if not first < record <= end:
            continue
        # The US market moved to T+1 settlement on May 28, 2024.
        day = previous[record] if record < "2024-05-28" else record
        if day in schedule or terms[0].quantize(Decimal(".001"), rounding=ROUND_HALF_UP) != market_dividends.get(day):
            raise ValueError(f"Filed cash and market ex-date differ for Brown-Forman on {day}")
        schedule[day] = terms
        proofs[day] = {"file": file, "declared": declared, "record": record, "paid": terms[1],
                       "usdPerShare": str(terms[0])}
    rows = SECONDARY_PAYMENT.findall(raw[spec["independentCalendar"]].decode())
    overlap = {day: (Decimal(amount), record, paid) for day, amount, record, paid in rows if first < day <= end}
    if len(overlap) != spec["calendarOverlap"] or any(
            schedule[day] != (amount, paid) or proofs[day]["record"] != record
            for day, (amount, record, paid) in overlap.items()):
        raise ValueError("The Brown-Forman dividend calendar disagrees with the exact issuer records")
    return schedule, proofs


def rollins_cash(raw, spec, market_dividends, ratio, first, end):
    name = spec["payoutTable"]
    by_date = defaultdict(list)
    for row in TRACK["REPLAY"]["table"](raw[name]):
        if len(row) == 5 and REGULAR["DATE"].fullmatch(row[0]) and first < row[0] <= end:
            by_date[row[0]].append(row[1])
    if {day for day, values in by_date.items() if len(values) > 1} != set(spec["combinedPayments"]):
        raise ValueError("The Rollins same-day regular and special dividend inventory differs")
    schedule = {}
    for day, terms in by_date.items():
        paid, = set(terms)
        if day > paid or day not in market_dividends:
            raise ValueError(f"Unverified Rollins calendar row on {day}")
        cash = market_dividends[day]
        if day < spec["split"]["session"]:
            cash = (cash * ratio).quantize(CENT)
        schedule[day] = cash, paid
    proofs = {day: {**proof, "file": spec["facts"]} for day, proof in
              REGULAR["filed_cash"](raw[spec["facts"]], spec, schedule, {}).items()}
    for day, terms in spec["payoutProofs"].items():
        verify_terms(raw, terms)
        if schedule[day] != (Decimal(terms["amount"]), terms["paid"]):
            raise ValueError(f"Rollins filed cash differs on {day}")
        proofs[day] = {**terms}
    return schedule, proofs


def resolve(ticker, spec, raw, sources, original, spy, rows, anchors, archive_source, dates):
    first, entry, forecast, end = dates
    sid = spec["securityId"]
    row, anchor = rows[sid], anchors[sid]
    if (anchor["ticker"], anchor["issuerId"], row["reason"], row["terminalClassCorroborated"]) != (
            ticker, spec["issuerId"], "corporate-action-chain-unreviewed", True) or row.get("documentedBounds"):
        raise ValueError(f"Wrong original security for {ticker}")
    if any(action["act_symbol"] == ticker for action in original["splits"]):
        raise ValueError(f"The original archive split inventory changed for {ticker}")
    fill, decision, trade_marks = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    prices, market_cash, ratio = price_and_action_series(raw, sources, spec)
    if prices[first] != Decimal(str(decision["close"])) or any(prices[d] != v for (_, d), v in trade_marks.items()):
        raise ValueError(f"Nominal price series differs from the frozen trade prices for {ticker}")
    market_cash = {d: n for d, n in market_cash.items() if first < d <= end}
    if len(market_cash) != spec["cashCount"]:
        raise ValueError(f"The cash inventory changed for {ticker}")
    split = spec.get("split")
    if split:
        schedule, proofs = rollins_cash(raw, spec, market_cash, ratio, first, end)
        independent = TRACK["nasdaq_closes"](raw[spec["independentHistory"]], ticker)
    else:
        schedule, proofs = brown_forman_cash(raw, spec, market_cash, prices, first, end)
        independent = CALENDAR["CASH"]["price_series"](raw, spec["independentPrices"], sources)
    if schedule.keys() != market_cash.keys() or schedule.keys() != proofs.keys():
        raise ValueError(f"Every market event needs issuer evidence for {ticker}")
    archived_rows = [r for r in original["dividends"] if r["act_symbol"] == ticker]
    archived_prices = SHARED["quote_rows"](archived_rows, "ex_date")
    old_amounts = {r["ex_date"]: Decimal(r["amount"]) for r in archived_rows}
    if (len(old_amounts) != len(archived_rows) or old_amounts.keys() - schedule.keys()
            or set(schedule) - old_amounts.keys() != set(spec.get("addedDates", []))
            or any(abs(amount - schedule[d][0]) > Decimal(".0005") for d, amount in old_amounts.items())):
        raise ValueError(f"Unexpected differences from archived dividends for {ticker}")
    recovered, price_sources = {}, {}
    for day in sorted(schedule.keys() | {forecast, end}):
        if day in independent and prices[day] != independent[day]:
            raise ValueError(f"Independent nominal close differs for {ticker} on {day}")
        if (ticker, day) in archived_prices:
            if archived_prices[ticker, day] != prices[day]:
                raise ValueError(f"The original cash mark differs for {ticker} on {day}")
            price_sources[day] = archive_source
        elif day in independent:
            price_sources[day] = sources[spec["history"]]["source"]
            if day in schedule:
                recovered[day] = str(prices[day])
        else:
            raise ValueError(f"No second nominal close for {ticker} on {day}")
    if set(recovered) != set(spec.get("addedDates", [])):
        raise ValueError(f"The recovered price inventory differs for {ticker}")
    isin = sid.removeprefix("ISIN:")
    if SHARED["terminal_nport"](spy, forecast, {isin})[isin] != prices[forecast]:
        raise ValueError(f"Terminal class price differs for {ticker}")
    actions = ORDINARY["cash_actions"](sid, {d: terms[0] for d, terms in schedule.items()}, prices,
                                       lambda d: sources[proofs[d]["file"]]["source"], price_sources)
    if split:
        for proof in split["proofs"]:
            verify_terms(raw, proof)
        day = split["session"]
        if not entry < day <= forecast or day not in prices:
            raise ValueError(f"Invalid effective split session for {ticker}")
        actions.append({"type": "split", "session": day, "securityId": sid, "newPerOld": float(ratio),
                        "source": sources[split["proofs"][0]["file"]]["source"]})
        actions.sort(key=lambda action: action["session"])

    def path(start, stop):
        return {"status": "filled", "entry": start, "actions": actions,
                "endQuotes": {sid: quoted(stop, prices[stop], price_sources[stop])}}

    row.update({"reason": None, "fromDecision": path(decision, forecast), "fromExecution": path(fill, end)})
    return {"securityId": sid, "cashCount": len(schedule), "cashFilings": dict(sorted(proofs.items())),
            "terminalCloses": {day: str(prices[day]) for day in (forecast, end)}, "split": split,
            "recoveredCloses": recovered, "nominalCashCorrections": {
                day: {"archive": str(value), "issuer": str(schedule[day][0])}
                for day, value in sorted(old_amounts.items()) if value != schedule[day][0]}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "split-and-class-cash-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "terminal-cash-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Share split and class cash evidence belongs to another decision")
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
    terminal, = args.market.glob(f"{dates[2]}-spy-*.xml")
    spy = checked(terminal, evidence["terminalHoldingsSha256"])
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {
        ticker: resolve(ticker, spec, raw, plan["sources"], original, spy, rows, anchors, evidence["marketSource"], dates)
        for ticker, spec in plan["positions"].items()
    }
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["splitAndClassCashSupplement"] = provenance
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
