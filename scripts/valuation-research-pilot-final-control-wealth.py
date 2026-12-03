"""Follow the last unbounded holdings in the June 2020 eligible control."""

import argparse
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import runpy
import subprocess

BASE = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-split-and-class-cash.py"))
PILOT, TERMINAL, CALENDAR, REGULAR, SHARED, EVENTS, ORDINARY, TRACK, DIVIDENDS = (
    BASE[key] for key in ("PILOT", "TERMINAL", "CALENDAR", "REGULAR", "SHARED", "EVENTS", "ORDINARY", "TRACK", "DIVIDENDS")
)
archive, checked, checksum, quoted, read_archive, verify_terms = (
    BASE[key] for key in ("archive", "checked", "checksum", "quoted", "read_archive", "verify_terms")
)
TERMINAL_CASH = BASE["BASE"]
NOMINAL = TERMINAL_CASH["BASE"]
CONTINUITY = NOMINAL["CONTINUITY"]
CENT = Decimal(".01")


def stockanalysis_dividends(raw, file, start, end):
    records = {}
    for day, amount, record, paid in BASE["SECONDARY_PAYMENT"].findall(raw[file].decode()):
        if start < day <= end:
            if day in records or not day <= record <= paid:
                raise ValueError(f"Invalid cash calendar record on {day} in {file}")
            records[day] = Decimal(amount), paid
    return records


def market_cash_rows(rows, ticker):
    selected = [row for row in rows if row["act_symbol"] == ticker]
    amounts = {row["ex_date"]: Decimal(row["amount"]) for row in selected}
    if len(amounts) != len(selected):
        raise ValueError(f"Duplicate archived cash for {ticker}")
    return amounts, {day: q for (_, day), q in SHARED["quote_rows"](selected, "ex_date").items()}


def terminal_mark(fund, sid, day, prices):
    isin = sid.removeprefix("ISIN:")
    if SHARED["terminal_nport"](fund, day, {isin})[isin] != prices[day]:
        raise ValueError(f"Terminal filing differs from the quoted price for {sid}")


def position_cash(sid, payments, prices, proofs, sources, quote_sources):
    return ORDINARY["cash_actions"](sid, {d: amount for d, (amount, _) in payments.items()}, prices,
                                    lambda d: sources[proofs[d]["file"]]["source"], quote_sources)


def coterra(spec, raw, sources, market, spy, revision, archive_source, trade, dates):
    first, entry, forecast, end = dates
    sid = spec["securityId"]
    session = spec["rename"]["session"]
    for event in (spec["rename"], spec["afterHorizon"], spec["combinedCashProof"], spec["specialProof"]):
        verify_terms(raw, event)
    if not entry < session < forecast <= end < spec["afterHorizon"]["session"]:
        raise ValueError("The registered Coterra corporate action window differs")
    for filename in (spec["archivedCash"], spec["archivedCloses"], spec["archivedSplits"]):
        market[filename] = SHARED["dolt_rows"](raw[filename], revision, sources[filename]["source"])
    if any(row["act_symbol"] in ("COG", "CTRA") and (row["act_symbol"] == "COG" or row["ex_date"] >= session)
           for row in market[spec["archivedSplits"]]):
        raise ValueError("Unexpected split during the Cabot/Coterra holding")
    older_cash, older_prices = market_cash_rows(market["dividends"], "COG")
    copied_old_cash, copied_old_prices = market_cash_rows(market[spec["archivedCash"]], "COG")
    successor_cash, successor_prices = market_cash_rows(market[spec["archivedCash"]], "CTRA")
    if older_cash != copied_old_cash or older_prices != copied_old_prices:
        raise ValueError("The original Cabot archived cash did not reproduce")
    begin, _, _ = REGULAR["source_tables"](raw, "COG", {})
    begin = {d: v for d, v in begin.items() if first < d < session}
    continuation = stockanalysis_dividends(raw, spec["cashCalendar"], session, end)
    if len(begin) != spec["legacyCount"] or len(continuation) != spec["newCount"]:
        raise ValueError("The Cabot/Coterra payout counts differ")
    if older_cash != {d: amount for d, (amount, _) in begin.items()} or successor_cash.keys() != continuation.keys():
        raise ValueError("Archived dividend dates or legacy amounts changed")
    corrections = {d: (str(old), str(continuation[d][0])) for d, old in successor_cash.items() if old != continuation[d][0]}
    if corrections != {spec["combinedCashDate"]: tuple(spec["combinedCashAmounts"])}:
        raise ValueError("Unreconciled base and variable Coterra payout")
    payments = begin | continuation
    proofs = CONTINUITY["verify_payouts"](raw, spec, payments)

    legacy_close = REGULAR["BASE"]["archived_closes"](raw[spec["legacyPrices"]])
    if {d: legacy_close.get(d) for d in older_prices} != older_prices:
        raise ValueError("Legacy Cabot reinvestment closes disagree")
    close_rows = SHARED["quote_rows"](market[spec["archivedCloses"]], "date")
    if (trade["COG", entry] != close_rows["COG", entry] or
            legacy_close[spec["lastLegacySession"]] != close_rows["COG", spec["lastLegacySession"]]):
        raise ValueError("Cabot listing continuity differs at the old symbol")
    new_quotes = CALENDAR["CASH"]["price_series"](raw, spec["independentPrices"], sources)
    matches = {d: q for d, q in successor_prices.items() if new_quotes[d] == q}
    if matches != successor_prices:
        raise ValueError("Independent Coterra dividend prices do not match the archived nominal closes")
    missing = continuation.keys() - successor_prices.keys()
    if missing != {spec["specialDate"]}:
        raise ValueError("The missing Coterra reinvestment date differs")
    day = spec["specialDate"]
    published, = [row for row in TRACK["REPLAY"]["table"](raw[spec["specialPriceTable"]])
                  if len(row) == 5 and row[0] == day]
    if (Decimal(published[4].split()[0]) != new_quotes[day] or Decimal(published[2].split()[0]) != continuation[day][0]
            or published[1] != continuation[day][1]):
        raise ValueError("Independent Coterra special-dividend marks differ")
    prices = older_prices | successor_prices | {day: new_quotes[day]}
    marks = {d: close_rows["CTRA", d] for d in (forecast, end)}
    if any(marks[d] != new_quotes[d] for d in marks):
        raise ValueError("Coterra terminal nominal closing prices differ")
    terminal_mark(spy, sid, forecast, marks)
    quote_sources = dict.fromkeys(older_prices, archive_source)
    quote_sources.update(dict.fromkeys(successor_prices, sources[spec["archivedCash"]]["source"]))
    quote_sources[day] = sources[spec["independentPrices"]["history"]]["source"]
    actions = position_cash(sid, payments, prices, proofs, sources, quote_sources)
    ends = {d: {sid: quoted(d, q, sources[spec["archivedCloses"]]["source"])} for d, q in marks.items()}
    return actions, ends, {"securityId": sid, "sameShareRename": spec["rename"], "cashFilings": proofs,
                           "cashCount": len(payments), "combinedCashCorrection": corrections,
                           "recoveredCloses": {day: str(prices[day])}, "terminalCloses": {d: str(q) for d, q in marks.items()}}


def bdx_price_basis(raw, spec, archive_marks, split_session, end):
    vendor = TRACK["nasdaq_closes"](raw[spec["exchangePrices"]], "BDX")
    if (min(vendor), max(vendor), len(vendor)) != ("2020-11-27", end, 1152):
        raise ValueError("The Becton Dickinson exchange price window differs")
    chart = json.loads(raw[spec["earlierPrices"]], parse_float=Decimal)["chart"]
    data, = chart["result"]
    meta = data["meta"]
    if (meta["symbol"], meta["exchangeName"], meta["currency"], meta["exchangeTimezoneName"], chart["error"]) != (
            "BDX", "NYQ", "USD", "America/New_York", None):
        raise ValueError("The earlier Becton Dickinson quote source has the wrong listing")
    table, = data["indicators"]["quote"]
    days = list(map(DIVIDENDS["study_date"], data["timestamp"]))
    yahoo = {day: c for day, c, v in zip(days, table["close"], table["volume"]) if c is not None and v > 0}
    if len(days) != len(yahoo) or len(set(days)) != len(days):
        raise ValueError("Missing earlier Becton Dickinson trade quotes")
    pairs = {
        "beforeDistribution": {d: (q, vendor[d]) for d, q in archive_marks.items() if d in vendor and d < split_session},
        "afterDistribution": {d: (q, vendor[d]) for d, q in archive_marks.items() if d in vendor and d >= split_session},
        "independentBeforeDistribution": {d: (q, yahoo[d]) for d, q in archive_marks.items() if d in yahoo and d < split_session},
    }
    if any(len(series) < spec["minBasisAnchors"][k] for k, series in pairs.items()):
        raise ValueError("Insufficient Becton Dickinson price-basis anchors")
    basis = {k: CONTINUITY["corroborate_basis"]("BDX", series, spec["priceBasisRanges"][k]) for k, series in pairs.items()}

    def restored(day, source, name):
        ratio = basis[name]
        tick = CONTINUITY["PRICE_ROUNDING"]
        low = ((source[day] - tick) * Decimal(ratio["lower"])).quantize(CENT, rounding=ROUND_HALF_UP)
        high = ((source[day] + tick) * Decimal(ratio["upper"])).quantize(CENT, rounding=ROUND_HALF_UP)
        if low != high:
            raise ValueError(f"An adjusted Becton Dickinson mark does not resolve to one cent on {day}")
        return low

    day = spec["missingDividend"]["session"]
    after = {d: restored(d, vendor, "afterDistribution") for d in archive_marks if d >= split_session}
    if after != {d: q for d, q in archive_marks.items() if d >= split_session}:
        raise ValueError("Rebased Becton Dickinson closing marks differ")
    recover = restored(day, vendor, "beforeDistribution")
    if recover != restored(day, yahoo, "independentBeforeDistribution"):
        raise ValueError("The two providers disagree on the recovered Becton Dickinson mark")
    yahoo_cash = {DIVIDENDS["study_date"](r["date"]): r["amount"] for r in data["events"]["dividends"].values()}
    low = Decimal(basis["independentBeforeDistribution"]["lower"])
    if (yahoo_cash[day] * low).quantize(CENT) != Decimal(spec["missingDividend"]["amount"]):
        raise ValueError("The independent adjusted cash payment differs on the recovered session")
    return recover, basis


def embecta(raw, sources, spec, session, forecast, end):
    ticker, sid = spec["ticker"], spec["securityId"]
    exchange = TERMINAL_CASH["PUBLISHED"]["exchange_distributions"](
        raw, sources, spec["exchangeCalendar"], ticker, session, end)
    secondary = stockanalysis_dividends(raw, spec["secondaryCalendar"], session, end)
    if secondary != exchange or len(exchange) != spec["cashCount"]:
        raise ValueError("Embecta dividend calendars disagree")
    proofs = CONTINUITY["verify_payouts"](raw, spec, exchange)
    daily = CALENDAR["CASH"]["price_series"](raw, spec["independentPrices"], sources)
    nasdaq = TRACK["nasdaq_closes"](raw[spec["exchangePrices"]], ticker)
    yahoo, yahoo_cash = DIVIDENDS["series"](raw[spec["earlierPrices"]], ticker, "NMS")
    if {day: a for day, a in yahoo_cash.items() if session < day <= end} != {day: a for day, (a, _) in exchange.items()}:
        raise ValueError("Independent Embecta cash history disagrees")
    for day in exchange.keys() | {session, forecast, end}:
        if daily[day] != yahoo[day] or (day in nasdaq and daily[day] != nasdaq[day]):
            raise ValueError(f"Independent Embecta marks disagree on {day}")
    terminal_mark(TERMINAL["fund_bytes"](raw, None, spec), sid, forecast, daily)
    source = sources[spec["independentPrices"]["history"]]["source"]
    return (position_cash(sid, exchange, daily, proofs, sources, dict.fromkeys(exchange, source)),
            {d: quoted(d, daily[d], source) for d in (forecast, end)}, proofs)


def becton(spec, raw, sources, original, spy, archive_source, trade, dates):
    first, entry, forecast, end = dates
    sid = spec["securityId"]
    spin, later = spec["distribution"], spec["afterHorizon"]
    session = spin["session"]
    if not entry < session < forecast <= end < later["session"]:
        raise ValueError("The registered Becton Dickinson corporate action window differs")
    for proof in [*spin["proofs"], later]:
        verify_terms(raw, proof)
    amounts, prices = market_cash_rows(original["dividends"], "BDX")
    missing = spec["missingDividend"]
    day = missing["session"]
    if day in amounts or set(amounts) != set(prices):
        raise ValueError("The archived Becton Dickinson dividend inventory differs")
    prices[day], basis = bdx_price_basis(raw, spec, {**prices, **{d: q for (_, d), q in trade.items()}}, session, end)
    amounts[day] = Decimal(missing["amount"])
    calendar, _, _ = REGULAR["source_tables"](raw, "BDX", {})
    calendar = {d: paid for d, (_, paid) in calendar.items() if first < d <= end}
    if len(calendar) != spec["cashCount"] or calendar.keys() != amounts.keys():
        raise ValueError("The Becton Dickinson nominal cash period differs")
    payments = {d: (amounts[d], paid) for d, paid in calendar.items()}
    proofs = CONTINUITY["verify_payouts"](raw, spec, payments)
    cash_sources = dict.fromkeys(payments, archive_source)
    cash_sources[day] = sources[spec["exchangePrices"]]["source"]
    actions = position_cash(sid, payments, prices, proofs, sources, cash_sources)
    marks = {d: trade["BDX", d] for d in (forecast, end)}
    terminal_mark(spy, sid, forecast, marks)
    child_id = spin["child"]["securityId"]
    child_actions, child_marks, child_proofs = embecta(raw, sources, spin["child"], session, forecast, end)
    actions.append({"type": "distribution", "session": session, "securityId": sid,
                    "childId": child_id, "sharesPerParent": spin["numerator"] / spin["denominator"],
                    "source": sources[spin["proofs"][0]["file"]]["source"]})
    actions = sorted(actions + child_actions, key=lambda item: item["session"])
    ends = {d: {sid: quoted(d, q, archive_source), child_id: child_marks[d]} for d, q in marks.items()}
    return actions, ends, {"securityId": sid, "cashCount": len(payments), "cashFilings": proofs,
                           "priceBasis": basis, "recoveredCloses": {day: str(prices[day])},
                           "terminalCloses": {d: str(q) for d, q in marks.items()},
                           "distribution": {"session": session, "securityId": child_id, "cashFilings": child_proofs,
                                            "terminalCloses": {d: q["close"] for d, q in child_marks.items()}}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "final-control-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "split-and-class-cash-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Control wealth supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    first, entry, forecast, end = dates
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    revision = policy["decisionQuote"]["revision"]
    for file, digest in evidence["marketArtifacts"].items():
        kind = file.split("-")[0]
        if kind in ("closes", "dividends", "splits"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / file, digest), revision))
    terminal, = args.market.glob(f"{forecast}-spy-*.xml")
    spy = checked(terminal, evidence["terminalHoldingsSha256"])
    sources, archive_source = plan["sources"], evidence["marketSource"]
    raw, refs = SHARED["original_bytes"](args.sources, sources)
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        row, anchor = rows[sid], anchors[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"], row["terminalClassCorroborated"]) != (
                ticker, spec["issuerId"], "corporate-action-chain-unreviewed", ticker == "BDX"
        ) or row.get("documentedBounds") or any(r["act_symbol"] == ticker for r in original["splits"]):
            raise ValueError(f"The starting position differs for {ticker}")
        fill, decision, trade = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
        if ticker == "BDX":
            actions, ends, positions[ticker] = becton(spec, raw, sources, original, spy, archive_source, trade, dates)
        else:
            actions, ends, positions[ticker] = coterra(spec, raw, sources, original, spy, revision, archive_source, trade, dates)
        row.update({"reason": None, "terminalClassCorroborated": True,
                    "fromDecision": {"status": "filled", "entry": decision, "actions": actions, "endQuotes": ends[forecast]},
                    "fromExecution": {"status": "filled", "entry": fill, "actions": actions, "endQuotes": ends[end]}})
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["finalControlWealthSupplement"] = provenance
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
