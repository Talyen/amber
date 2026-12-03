"""Replay same-share ticker changes, continuing cash, and distributed shares."""

import argparse
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess

TERMINAL = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-terminal-continuity.py"))
ORDINARY, EVENTS, PILOT, SHARED, checked, checksum, archive, read_archive, quoted = (
    TERMINAL[k] for k in ("ORDINARY", "EVENTS", "PILOT", "SHARED", "checked", "checksum", "archive", "read_archive", "quoted")
)
REGULAR, TRACK, verify_terms = (ORDINARY[k] for k in ("REGULAR", "TRACK", "verify_terms"))
PRICE_ROUNDING = Decimal(".00005")


def calendar(raw, leg, start, stop, quotes):
    name = f"{leg['ticker'].lower()}-batch-digrin.htm"
    rows = TRACK["REPLAY"]["table"](raw[name])
    date = REGULAR["DATE"]
    payments, closes = {}, {}
    for row in rows:
        if len(row) != 5 or not date.fullmatch(row[0]) or not start < row[0] <= stop:
            continue
        day, paid, text, _, price = row
        amount, currency, *_ = text.split()
        if day in payments or not date.fullmatch(paid) or paid < day or currency != "USD" or Decimal(amount) <= 0:
            raise ValueError(f"Invalid cash calendar for {name} on {day}")
        payments[day] = Decimal(amount), paid
        if price.endswith(" USD"):
            closes[day] = Decimal(price.split()[0])
    for discarded, retained in leg.get("discardedCalendarDates", {}).items():
        if payments[discarded] != payments[retained] or discarded in quotes or retained not in quotes:
            raise ValueError(f"Ambiguous duplicate cash entry in {name}")
        del payments[discarded]
    for printed, proof in leg.get("correctedCalendarDates", {}).items():
        day, paid = proof["ex"], proof["paid"]
        cells = [day, proof["printedAmount"], "—", printed, paid]
        secondary = TRACK["REPLAY"]["table"](raw[proof["file"]])
        if day in payments or payments[printed] != (Decimal(proof["printedAmount"].removeprefix("$")), paid) or cells not in secondary:
            raise ValueError(f"Could not corroborate revised ex-date for {name}")
        payments[day] = payments.pop(printed)
    return payments, closes


def corroborate_basis(ticker, pairs, bounds):
    if len(pairs) < 2:
        raise ValueError(f"Insufficient nominal quote anchors for {ticker}")
    if not bounds:
        if any(nominal != other for nominal, other in pairs.values()):
            raise ValueError(f"Inconsistent nominal quotes for {ticker}")
        return None
    low = max(nominal / (other + PRICE_ROUNDING) for nominal, other in pairs.values())
    high = min(nominal / (other - PRICE_ROUNDING) for nominal, other in pairs.values())
    if not Decimal(bounds[0]) < low <= high < Decimal(bounds[1]):
        raise ValueError(f"Inconsistent pre-distribution price factor for {ticker}: {low} to {high}")
    return {"lower": str(low), "upper": str(high), "sessions": sorted(pairs)}


def verify_payouts(raw, spec, payments):
    proofs = {}
    if file := spec.get("facts"):
        content = raw[file]
        body = json.loads(content)
        if str(body["cik"]).zfill(10) != spec["issuerId"]:
            raise ValueError(f"Wrong company for {file}")
        if isinstance(body["cik"], str):
            body["cik"] = int(body["cik"])
            content = json.dumps(body).encode()
        proofs = {day: {**fact, "file": file} for day, fact in REGULAR["filed_cash"](content, spec, payments, {}).items()}
    for day, proof in spec.get("cashProofs", {}).items():
        verify_terms(raw, proof)
        amount, paid = payments[day]
        if (amount, paid) != (Decimal(proof["amount"]), proof["paid"]):
            raise ValueError(f"Issuer declaration differs on {day}")
        proofs[day] = {"file": proof["file"]}
    if proofs.keys() != payments.keys():
        raise ValueError(f"Missing issuer cash support for {spec['securityId']}: {sorted(payments.keys() - proofs.keys())}")
    return proofs


def trace_holding(raw, sources, spec, market, dates, market_source):
    start, forecast, end = dates
    market_ticker = spec["marketTicker"]
    quote_file = f"{market_ticker.lower()}-batch-hist.json"
    quotes = TRACK["nasdaq_closes"](raw[quote_file], market_ticker)
    if (min(quotes), max(quotes), len(quotes)) != (spec["quoteStart"], end, spec["quoteCount"]):
        raise ValueError(f"Unexpected quote coverage for {market_ticker}")
    if rename := spec.get("tickerChange"):
        previous_day = (date.fromisoformat(rename) - timedelta(days=1)).isoformat()
        if (len(spec["legs"]) != 2 or spec["legs"][0]["through"] != previous_day
                or spec["legs"][1]["ticker"] != market_ticker or rename not in quotes):
            raise ValueError(f"Ticker change does not reconcile for {market_ticker}")
    terminal = spec["terminal"]
    sid = spec["securityId"]
    isin = sid.removeprefix("ISIN:")
    if terminal.get("issuerName"):
        mark = EVENTS["CONTINUING"]["terminal_13f"](raw, isin[2:-1], terminal, forecast)
    else:
        fund = TERMINAL["fund_bytes"](raw, None, {"terminalFund": terminal})
        mark = SHARED["terminal_nport"](fund, forecast, {isin})[isin]
    if abs(mark - quotes[forecast]) > Decimal(".01"):
        raise ValueError(f"Dated institutional mark disagrees for {market_ticker}")

    payments, marks, mark_sources, overlap = {}, {}, {}, {}
    for leg in spec["legs"]:
        ticker = leg["ticker"]
        stop = leg.get("through", end)
        if start >= stop:
            raise ValueError(f"Invalid listing interval for {ticker}")

        def in_scope(day):
            return start < day <= stop

        if any(row["act_symbol"] == ticker and in_scope(row["ex_date"]) for row in market["splits"]):
            raise ValueError(f"Unreviewed split on {ticker}")
        calendar_payments, calendar_closes = calendar(raw, leg, start, stop, quotes)
        rows = [row for row in market["dividends"] if row["act_symbol"] == ticker and in_scope(row["ex_date"])]
        original_amounts = {row["ex_date"]: Decimal(row["amount"]) for row in rows}
        overrides = spec.get("cashProofs", {})
        for day, (amount, paid) in calendar_payments.items():
            if day in overrides:
                filed = overrides[day]
                if amount != Decimal(filed.get("displayedAmount", filed["amount"])):
                    raise ValueError(f"Published dividend differs for {ticker} on {day}")
                calendar_payments[day] = Decimal(filed["amount"]), paid
        if (len(rows) != len(original_amounts) or len(calendar_payments) != leg["cashCount"]
                or original_amounts.keys() - calendar_payments.keys()
                or calendar_payments.keys() - original_amounts.keys() != set(leg.get("addedCashDates", []))
                or any(calendar_payments[day][0] != value for day, value in original_amounts.items())):
            raise ValueError(f"Independent cash amounts or dates differ for {ticker}")
        old_marks = SHARED["quote_rows"](rows, "ex_date")
        if calendar_payments.keys() - {day for _, day in old_marks} != set(leg.get("recoveredCashCloses", [])):
            raise ValueError(f"The frozen reinvestment price gaps changed for {ticker}")
        without_early_corroboration = set()
        archived = market["closes"]
        for day in sorted(calendar_payments.keys() - {day for _, day in old_marks}):
            close = calendar_closes.get(day)
            if close is None or quotes.get(day) != close:
                raise ValueError(f"Recovered reinvestment close differs for {ticker} on {day}")
            marks[day], mark_sources[day] = close, sources[quote_file]["source"]
        for (_, day), close in old_marks.items():
            if day not in quotes and calendar_closes.get(day) != close:
                without_early_corroboration.add(day)
            marks[day], mark_sources[day] = close, market_source
        if without_early_corroboration != set(leg.get("archiveOnlyCashCloses", [])):
            raise ValueError(f"Early reinvestment close coverage differs for {ticker}")
        for day in sorted({d for t, d in (archived.keys() | old_marks.keys()) if t == ticker and in_scope(d)}):
            if day in quotes:
                nominal = old_marks.get((ticker, day), archived.get((ticker, day)))
                overlap[day] = nominal, quotes[day]
        payments.update(calendar_payments)
        start = stop
    if start != end or marks.keys() != payments.keys() or not {forecast, end} <= overlap.keys():
        raise ValueError(f"Incomplete trade or cash path for {market_ticker}")

    cut = spec.get("distributionSession", dates[0])
    old_overlap = {day: pair for day, pair in overlap.items() if day < cut}
    new_overlap = {day: pair for day, pair in overlap.items() if day >= cut}
    basis = None
    if spec.get("preDistributionPriceFactor"):
        basis = corroborate_basis(market_ticker, old_overlap, spec["preDistributionPriceFactor"])
    corroborate_basis(market_ticker, new_overlap, None)
    if day := spec.get("firstRegularSession"):
        if proof := spec.get("firstRegularCloseProof"):
            verify_terms(raw, proof)
            regular_close = Decimal(proof["close"])
        else:
            regular_close = market["closes"].get((market_ticker, day))
        if day != dates[0] or regular_close is None or regular_close != quotes.get(day):
            raise ValueError(f"Missing regular-way opening-session evidence for {market_ticker}")
    for proof in spec.get("noCashProofs", []):
        verify_terms(raw, proof)
    proofs = verify_payouts(raw, spec, payments)
    cash = ORDINARY["cash_actions"](sid, {day: cash[0] for day, cash in payments.items()}, marks,
                                    lambda day: sources[proofs[day]["file"]]["source"], mark_sources)
    ends = {day: quoted(day, quotes[day], sources[quote_file]["source"]) for day in (forecast, end)}
    return cash, ends, {"ticker": market_ticker, "securityId": sid, "cashFilings": proofs, "terminal": terminal,
                        "preDistributionPriceBasis": basis, "overlappingNominalCloses": sorted(new_overlap),
                        "cashClosesOutsideNasdaqHistory": sorted(payments.keys() - quotes.keys()),
                        "archiveOnlyCashCloses": sorted(day for leg in spec["legs"] for day in leg.get("archiveOnlyCashCloses", []))}


def admit_position(ticker, spec, raw, sources, original, market, row, anchor, dates, market_source):
    first, entry, forecast, end = dates
    sid = spec["securityId"]
    if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (
            ticker, spec["issuerId"], "corporate-action-chain-unreviewed") or row.get("documentedBounds"):
        raise ValueError(f"Wrong unresolved holding or share class for {ticker}")
    fill, decision, _ = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    for quote in (decision, fill):
        key = (ticker, quote["session"])
        if Decimal(str(quote["close"])) != market["closes"].get(key):
            raise ValueError(f"Frozen decision or fill differs for {ticker} on {quote['session']}")
    for proof in spec.get("continuityProofs", []):
        verify_terms(raw, proof)

    actions, parent_ends, parent = trace_holding(raw, sources, spec, market, (first, forecast, end), market_source)
    ends = {day: {sid: mark} for day, mark in parent_ends.items()}
    trace = {"securityId": sid, "parent": parent, "tickerChange": spec.get("tickerChange")}
    if distribution := spec.get("distribution"):
        for proof in distribution["proofs"]:
            verify_terms(raw, proof)
        session, child = spec["distributionSession"], distribution["child"]
        child_id = child["securityId"]
        if not entry < session < forecast or sid == child_id or child["firstRegularSession"] != session:
            raise ValueError(f"Invalid shareholder distribution for {ticker}")
        ratio = distribution["childShares"] / distribution["parentShares"]
        child_actions, child_ends, child_trace = trace_holding(
            raw, sources, child, market, (session, forecast, end), market_source)
        actions = sorted([*actions, {"type": "distribution", "session": session, "securityId": sid,
                                    "childId": child_id, "sharesPerParent": ratio,
                                    "source": sources[distribution["proofs"][0]["file"]]["source"]}, *child_actions],
                         key=lambda action: action["session"])
        for day, mark in child_ends.items():
            ends[day][child_id] = mark
        trace.update({"child": child_trace, "distributionSession": session, "sharesPerParent": ratio})

    def path(start, day):
        return {"status": "filled", "entry": start, "actions": actions, "endQuotes": ends[day]}

    row.update({"reason": None, "terminalClassCorroborated": True, "fromDecision": path(decision, forecast),
                "fromExecution": path(fill, end)})
    return trace


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "continuity-actions-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "delisted-cash-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Continuing actions belong to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for file, digest in evidence["marketArtifacts"].items():
        if file.startswith("closes-"):
            original["closes"].extend(SHARED["dolt_rows"](checked(args.market / file, digest), policy["decisionQuote"]["revision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    market = {kind: [row for file in files for row in SHARED["dolt_rows"](
        raw[file], policy["decisionQuote"]["revision"], plan["sources"][file]["source"])]
              for kind, files in plan["marketFiles"].items()}
    market["closes"] = SHARED["quote_rows"](market["closes"], "date")
    indexed = {row["securityId"]: row for row in evidence["rows"]}
    positions = {ticker: admit_position(ticker, spec, raw, plan["sources"], original, market, indexed[spec["securityId"]],
                                       anchors[spec["securityId"]], dates, evidence["marketSource"])
                 for ticker, spec in plan["positions"].items()}
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["continuityActionsSupplement"] = provenance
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
