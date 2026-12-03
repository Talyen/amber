"""Replay continuing holdings through verified split dates and original cash amounts."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP
from math import prod
import json
from pathlib import Path
import re
import runpy
import subprocess
from urllib.parse import urlparse

REGULAR = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-regular-distributions.py"))
PILOT, SHARED, TRACK, DIVIDENDS = (REGULAR[k] for k in ("PILOT", "SHARED", "TRACK", "DIVIDENDS"))
checked, checksum, archive, read_archive, quoted = (
    REGULAR[k] for k in ("checked", "checksum", "archive", "read_archive", "quoted")
)
cash_actions = REGULAR["BASE"]["cash_actions"]
CENT, AMOUNT_TOLERANCE = Decimal(".01"), Decimal(".0005")


def filing_text(content, file):
    if file.endswith(".pdf"):
        extracted = subprocess.check_output(["pdftotext", "-layout", "-", "-"], input=content).decode()
    else:
        visible = runpy.run_path(SHARED["VISIBLE"])["visible_blocks"]
        extracted = " ".join(visible(content))
    return " ".join(extracted.split())


def verify_terms(raw, proof):
    file = proof["file"]
    text = filing_text(raw[file], file)
    if not all(re.search(pattern, text, re.IGNORECASE) for pattern in proof["patterns"]):
        raise ValueError(f"Shareholder action terms differ in {file}")


def nominal_close(price, factor):
    return (price * factor).quantize(CENT, rounding=ROUND_HALF_UP)


def pick_rows(original, kind, ticker):
    return [row for row in original[kind] if row["act_symbol"] == ticker]


def make_splits(ticker, spec, raw, original, sources, prices, first, end):
    verified, rejected = spec["splits"], spec.get("rejectedSplitFlags", {})
    rows = pick_rows(original, "splits", ticker)
    flags = {r["ex_date"]: Decimal(r["to_factor"]) / Decimal(r["for_factor"]) for r in rows}
    expected = {**{day: entry["ratio"] for day, entry in verified.items()}, **rejected}
    if len(flags) != len(rows) or flags != expected or verified.keys() & rejected.keys():
        raise ValueError(f"Split flag inventory differs for {ticker}")
    current_id, actions, successors = spec["securityId"], [], {}
    for day, event in sorted(verified.items()):
        verify_terms(raw, event)
        if not first < day <= end or day not in prices or event["ratio"] <= 1:
            raise ValueError(f"Invalid in-window split for {ticker} on {day}")
        action = {"session": day, "securityId": current_id, "source": sources[event["file"]]["source"]}
        if successor := event.get("successor"):
            verify_terms(raw, successor)
            new_id = successor["securityId"]
            cusip = new_id.removeprefix("ISIN:")[2:-1]
            if new_id == current_id or cusip not in "".join(successor["patterns"]):
                raise ValueError(f"Mismatched successor proof for {ticker}")
            action.update({"type": "exit", "successor": {"securityId": new_id, "sharesPerOld": event["ratio"]},
                           "source": sources[successor["file"]]["source"]})
            current_id = new_id
            successors[day] = new_id
        else:
            action.update({"type": "split", "newPerOld": event["ratio"]})
        actions.append(action)
    after_exit = spec.get("laterQuoteSplit")
    if after_exit:
        verify_terms(raw, after_exit)
        if after_exit["session"] <= end or after_exit["ratio"] <= 1:
            raise ValueError(f"Invalid post-window quote adjustment for {ticker}")
    return actions, successors, current_id


def exchange_calendar(raw, sources, file, ticker):
    url = urlparse(sources[file]["source"])
    document = json.loads(raw[file])
    if ((url.scheme, url.hostname, url.path) != ("https", "api.nasdaq.com", f"/api/quote/{ticker}/dividends")
            or document["status"]["rCode"] != 200):
        raise ValueError(f"Invalid exchange dividend source for {ticker}")
    return document["data"]["dividends"]["rows"]


def make_dividends(ticker, spec, raw, sources, original, closes, vendor, factor, first, end, market_source):
    archived = pick_rows(original, "dividends", ticker)
    registration = spec.get("cash")
    if registration is None:
        if archived:
            raise ValueError(f"Unexpected archived cash for {ticker}")
        proof = spec.get("noCash")
        if proof:
            verify_terms(raw, proof)
        else:
            exchange = exchange_calendar(raw, sources, spec["noCashExchange"], ticker)
            facts = json.loads(raw[spec["noCashFacts"]])
            tags = facts["facts"]["us-gaap"]
            if (exchange is not None or str(facts["cik"]).zfill(10) != spec["issuerId"]
                    or any("dividend" in key.lower() for key in tags)):
                raise ValueError(f"Unexpected exchange cash history for {ticker}")
        return [], {}
    aliases = {f"{ticker.lower()}-batch-{name}.htm": raw[registration[key]]
               for name, key in (("digrin", "table"), ("crosscheck", "crosscheck"))}
    payments, marks, cross = REGULAR["source_tables"](aliases, ticker, registration)
    archive_amounts = {row["ex_date"]: Decimal(row["amount"]) for row in archived}
    archive_quotes = SHARED["quote_rows"](archived, "ex_date")
    dates = {day for day in payments if first < day <= end}
    added, corrected = registration.get("added", {}), registration.get("corrected", {})
    if (len(archive_amounts) != len(archived) or len(dates) != registration["count"]
            or dates - archive_amounts.keys() != added.keys() or archive_amounts.keys() - dates
            or corrected.keys() - archive_amounts.keys()):
        raise ValueError(f"Cash date inventory differs for {ticker}")
    exchange_cash = {}
    if file := registration.get("exchangeCash"):
        for item in exchange_calendar(raw, sources, file, ticker):
            day = datetime.strptime(item["exOrEffDate"], "%m/%d/%Y").date().isoformat()
            if first < day <= end:
                paid = datetime.strptime(item["paymentDate"], "%m/%d/%Y").date().isoformat()
                if (day in exchange_cash or item["type"] != "Cash" or item["currency"] != "USD"
                        or day not in payments or payments[day][1] != paid or day > paid):
                    raise ValueError(f"Unexpected exchange cash record for {ticker} on {day}")
                exchange_cash[day] = Decimal(item["amount"].removeprefix("$"))
        if exchange_cash.keys() != dates:
            raise ValueError(f"Exchange dividend calendar differs for {ticker}")
    nominal, matches, prices, price_sources, sources_by_day = {}, {}, {}, {}, {}
    for day, (amount, paid) in payments.items():
        converted = amount * factor(day)
        if day in corrected:
            proof = corrected[day]
            verify_terms(raw, proof)
            original_value, new = Decimal(proof["archivedAmount"]), Decimal(proof["amount"])
            if (archive_amounts[day] != original_value or abs(new - converted) > AMOUNT_TOLERANCE
                    or exchange_cash.get(day) != new):
                raise ValueError(f"Both original and corrected cash need evidence for {ticker} on {day}")
            nominal[day] = (new, paid)
            matches[day] = proof["file"]
        else:
            known = archive_amounts.get(day, converted)
            if abs(known - converted) > AMOUNT_TOLERANCE:
                raise ValueError(f"Nominal cash basis differs for {ticker} on {day}")
            nominal[day] = (known, paid)

    if any(nominal[day][0] != value for day, value in exchange_cash.items()):
        raise ValueError(f"Nominal cash does not agree with the exchange for {ticker}")
    facts = raw[registration["facts"]]
    for series in (nominal, payments):
        declared = {day: (amount, paid, cross[day][2], cross[day][3])
                    for day, (amount, paid) in series.items() if day in cross and cross[day][:2] == payments[day]}
        for day, receipt in REGULAR["filed_cash"](facts, spec, series, declared).items():
            matches.setdefault(day, receipt)
    for day, proof in registration.get("additionalFilings", {}).items():
        verify_terms(raw, proof)
        if nominal[day] != (Decimal(proof["amount"]), proof["paidOn"]):
            raise ValueError(f"Declared cash amount or payable date differs for {ticker} on {day}")
        matches.setdefault(day, proof["file"])
    if dates - matches.keys():
        raise ValueError(f"Missing filed cash support for {ticker}: {sorted(dates - matches.keys())}")

    supplemental = {}
    quote_source = sources[spec["quotes"]]["source"]
    for day in sorted(dates):
        archived_quote, exchange = archive_quotes.get((ticker, day)), closes.get(day)
        published = marks.get(day)
        independent = cross.get(day)
        cross_payment = independent is not None and independent[:2] == payments[day]
        cross_quote = day in vendor and independent is not None and independent[3] == vendor[day].quantize(CENT)
        if day in added:
            proof = added[day]
            if proof == "payout-and-close":
                confirmed = cross_payment and cross_quote
            elif proof == "exchange-cash-calendar":
                confirmed = day in exchange_cash and day in closes and (exchange == published or cross_quote)
            else:
                raise ValueError(f"Unknown cash addition evidence for {ticker} on {day}")
            if not confirmed:
                raise ValueError(f"Missing independent evidence for added cash and close for {ticker} on {day}")
        if archived_quote is not None:
            if exchange is None:
                # The earlier Digrin marks are rounded at the vendor's share basis.
                early_factor = registration["earliestQuoteFactor"]
                agrees = published is not None and abs(published * early_factor - archived_quote) <= CENT * early_factor / 2
            else:
                agrees = exchange == archived_quote
            if not agrees:
                raise ValueError(f"Archived cash close disagrees with its independent evidence for {ticker} on {day}")
            prices[day], price_sources[day] = archived_quote, market_source
        else:
            if exchange is None or (exchange != published and not cross_quote):
                raise ValueError(f"Missing independently reconciled cash close for {ticker} on {day}")
            prices[day], price_sources[day] = exchange, quote_source
            supplemental[day] = str(exchange)
        proof_file = matches[day] if isinstance(matches[day], str) else registration["facts"]
        sources_by_day[day] = sources[proof_file]["source"]
    return cash_actions(spec["securityId"], {day: nominal[day][0] for day in dates}, prices,
                        sources_by_day.__getitem__, price_sources), {
        "filedCash": {day: matches[day] for day in sorted(dates)}, "supplementalCloses": supplemental,
        "addedDividends": list(added), "correctedDividends": {
            day: {"archiveAmount": proof["archivedAmount"], "nominalAmount": proof["amount"], "filing": proof["file"]}
            for day, proof in corrected.items()
        },
    }


def add_paths(plan, raw, original, fund, evidence, anchors, dates):
    first, entry, forecast, end = dates
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        anchor, row = anchors[sid], rows[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (
                ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Frozen identity or evidence differs for {ticker}")
        quote_file = spec["quotes"]
        vendor = TRACK["nasdaq_closes"](raw[quote_file], ticker)
        if (min(vendor), max(vendor), len(vendor)) != ("2020-11-27", end, 1152):
            raise ValueError(f"Exchange price coverage differs for {ticker}")
        splits, successors, last = make_splits(ticker, spec, raw, original, plan["sources"], vendor, first, end)
        if row["terminalClassCorroborated"] != (sid == last):
            raise ValueError(f"Unexpected terminal class continuity for {ticker}")
        later_factor = spec.get("laterQuoteSplit", {}).get("ratio", 1)

        def factor(day):
            return later_factor * prod(event["ratio"] for date, event in spec["splits"].items() if day < date)

        exchange = {day: nominal_close(price, factor(day)) for day, price in vendor.items()}
        archived = {day: price for (_, day), price in SHARED["quote_rows"](pick_rows(original, "closes", ticker), "date").items()}
        overlap = archived.keys() & exchange.keys()
        if len(overlap) < 4 or any(exchange[day] != archived[day] for day in overlap):
            raise ValueError(f"Split-adjusted price coverage disagrees with the original archive for {ticker}")
        closing_isin = last.removeprefix("ISIN:")
        mark = SHARED["terminal_nport"](fund, forecast, {closing_isin})[closing_isin]
        fill = row["fromExecution"]["entry"]
        if (abs(mark - exchange[forecast]) > CENT or fill["session"] != entry
                or Decimal(str(fill["close"])) != archived[entry]):
            raise ValueError(f"Frozen entry or filed terminal mark differs for {ticker}")

        dividends, trace = make_dividends(ticker, spec, raw, plan["sources"], original, exchange, vendor, factor,
                                         first, end, evidence["marketSource"])
        if {a["session"] for a in dividends} & spec["splits"].keys():
            raise ValueError(f"Cash and split on the same session require explicit ordering for {ticker}")
        for payment in dividends:
            for date, successor in successors.items():
                if date < payment["session"]:
                    payment["securityId"] = successor
        actions = sorted(splits + dividends, key=lambda action: action["session"])

        def path(start, stop):
            return {"status": "filled", "entry": start, "actions": actions,
                    "endQuotes": {last: quoted(stop, exchange[stop], evidence["marketSource"])}}

        row.update({"reason": None, "terminalClassCorroborated": True, "fromDecision": path(
            quoted(first, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), forecast),
            "fromExecution": path(fill, end)})
        positions[ticker] = {"securityId": sid, "terminalSecurityId": last, "splits": splits,
                             "rejectedSplitFlags": spec.get("rejectedSplitFlags", {}), "cashDistributions": len(dividends),
                             "postWindowQuoteBasisFactor": later_factor, "crossCheckedCloses": sorted(overlap), **trace}
    return positions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "split-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "separation-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Split supplement belongs to another decision")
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
    evidence["splitWealthSupplement"] = provenance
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
