"""Reconcile a batch of continuing holdings with cash distributions."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import re
import runpy
import subprocess

BASE = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-replacements.py"))
PILOT, SHARED, TRACK, DIVIDENDS = (BASE[k] for k in ("PILOT", "SHARED", "TRACK", "DIVIDENDS"))
checked, checksum, archive, read_archive, quoted = (BASE[k] for k in ("checked", "checksum", "archive", "read_archive", "quoted"))
CENT = Decimal(".01")
TOLERANCE = Decimal(".0005")
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


def source_tables(raw, ticker, spec):
    prefix = ticker.lower()
    table = TRACK["REPLAY"]["table"]
    factor = Decimal(spec.get("basisFactor", 1))
    payments, close = {}, {}
    for row in table(raw[f"{prefix}-batch-digrin.htm"]):
        if len(row) != 5 or not DATE.fullmatch(row[0]) or not "2019-01-01" <= row[0] <= "2026-07-01":
            continue
        ex, paid, text, _, price = row
        amount = Decimal(text.split()[0])
        if factor != 1 and ex < spec["splitSession"] and ex not in spec.get("duplicateDates", {}):
            amount *= factor
        if ex in payments or not DATE.fullmatch(paid) or paid < ex or amount <= 0:
            raise ValueError(f"Invalid secondary dividend for {ticker} on {ex}")
        payments[ex] = (amount, paid)
        if price.endswith(" USD"):
            close[ex] = Decimal(price.split()[0])
    for duplicate, retained in spec.get("duplicateDates", {}).items():
        if payments[duplicate] != payments[retained]:
            raise ValueError(f"Payouts for {ticker} {duplicate} and {retained} differ")
        del payments[duplicate]
        close.pop(duplicate, None)

    cross = {}
    cross_file = f"{prefix}-batch-crosscheck.htm"
    if cross_file in raw:
        for row in table(raw[cross_file]):
            if len(row) != 5 or not row[1].startswith("$") or not row[4].startswith("$"):
                continue
            try:
                ex, declared, paid = [datetime.strptime(row[i], "%b %d, %Y").date().isoformat() for i in (0, 2, 3)]
            except ValueError:
                continue
            amount, mark = [TRACK["usd"](row[i].replace(" ", "")) for i in (1, 4)]
            if ex in cross or not declared <= ex <= paid:
                raise ValueError(f"Ambiguous published cross-check for {ticker} {ex}")
            cross[ex] = (amount, paid, declared, mark)
    for before, after in spec.get("revisedDates", {}).items():
        if after in payments or cross[after][:2] != payments.get(before):
            raise ValueError(f"Revised date does not carry the same cash payment for {ticker}")
        payments[after] = payments.pop(before)
        close.pop(before, None)
    return payments, close, cross


def filed_cash(raw, spec, payments, cross):
    issuer = spec["issuerId"]
    start, end = "2019-01-01", "2026-07-01"
    by_ex = {day: amount for day, (amount, _) in payments.items()}
    matches = DIVIDENDS["issuer_periods"](raw, issuer, by_ex, start, end)
    facts = json.loads(raw, parse_float=Decimal)
    tags = facts["facts"]["us-gaap"]
    dates = {
        "CommonStockDividendsPerShareCashPaid": {day: paid for day, (_, paid) in payments.items()},
        "CommonStockDividendsPerShareDeclared": {day: row[2] for day, row in cross.items() if payments.get(day) == row[:2]},
    }
    for tag, mapping in dates.items():
        aligned = defaultdict(Decimal)
        for day, reference in mapping.items():
            aligned[reference] += by_ex[day]
        subset = {"cik": facts["cik"], "facts": {"us-gaap": {tag: tags.get(tag, {})}}}
        supported = DIVIDENDS["issuer_periods"](json.dumps(subset, default=str).encode(), issuer, aligned, start, end)
        for day, reference in mapping.items():
            if reference in supported:
                matches.setdefault(day, supported[reference])
    return matches


def verified_cash(raw, ticker, spec, original, nasdaq, sources, market_source, first, end):
    prefix = ticker.lower()
    payments, close, cross = source_tables(raw, ticker, spec)
    in_scope = {day: cash[0] for day, cash in payments.items() if first < day <= end}
    old = {row["ex_date"]: Decimal(row["amount"]) for row in original if row["act_symbol"] == ticker}
    old_quotes = SHARED["quote_rows"](original, "ex_date")
    if (len(in_scope) != spec["dividendCount"] or in_scope.keys() - old.keys() != spec.get("addedDividends", {}).keys()
            or old.keys() - in_scope.keys() or any(abs(value - in_scope[day]) > TOLERANCE for day, value in old.items())):
        raise ValueError(f"Original nominal dividends differ for {ticker}")
    fact_file = f"{prefix}-batch-facts.json"
    matches = filed_cash(raw[fact_file], spec, payments, cross)
    if in_scope.keys() - matches.keys():
        raise ValueError(f"Missing filed cash amounts for {ticker}: {sorted(in_scope.keys() - matches.keys())}")
    exchange_source = sources[f"{prefix}-batch-hist.json"]["source"]
    prices, price_sources = {}, {}
    for day in sorted(in_scope):
        existing = old_quotes.get((ticker, day))
        primary = nasdaq.get(day)
        if day in spec.get("addedDividends", {}):
            proof = spec["addedDividends"][day]
            if proof == "payout-and-close":
                if cross.get(day, ())[:2] != payments[day] or primary != cross[day][3]:
                    raise ValueError(f"Unverified independent payout and close for {ticker} {day}")
            elif proof == "exchange-dividend-table":
                vendor = raw[f"{prefix}-batch-cash.htm"]
                if not re.search(rb"<title>" + ticker.encode() + rb" Dividends\b", vendor):
                    raise ValueError("The exchange dividend evidence does not identify the security")
                market_row, = [row for row in TRACK["REPLAY"]["table"](vendor) if len(row) == 5 and row[0] == day]
                if TRACK["usd"](market_row[1]) != payments[day][0] or market_row[4] != payments[day][1] or primary != close[day]:
                    raise ValueError(f"Unverified exchange payout and close for {ticker} {day}")
            else:
                raise ValueError("Unknown independent payout evidence")
        elif existing is not None:
            if existing != (primary if primary is not None else close.get(day)):
                raise ValueError(f"Independent close differs from archive for {ticker} {day}")
        elif primary is None or primary != close.get(day):
            raise ValueError(f"Missing independent close for {ticker} {day}")
        prices[day] = existing if existing is not None else primary
        price_sources[day] = market_source if existing is not None else exchange_source
    actions = BASE["cash_actions"](spec["securityId"], in_scope, prices, lambda _: sources[fact_file]["source"], price_sources)
    return actions, {day: matches[day] for day in sorted(in_scope)}


def add_paths(plan, raw, original, fund, evidence, anchor, dates):
    first, entry, forecast, end = dates
    originals = SHARED["quote_rows"](original["closes"], "date")
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {}
    for ticker, spec in plan["positions"].items():
        sid, key = spec["securityId"], ticker.lower()
        decision, found = anchor[sid], rows[sid]
        if (decision["ticker"], decision["issuerId"], found["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Frozen identity differs for {ticker}")
        if any(r["act_symbol"] == ticker for r in original["splits"]) or (
                not found["terminalClassCorroborated"] and "terminal13F" not in spec):
            raise ValueError(f"A split or unverified terminal share class affects {ticker}")
        factor = Decimal(spec.get("basisFactor", 1))
        if factor != 1:
            DIVIDENDS["confirm_filing"](raw, spec["splitFiling"])
            if spec["splitSession"] <= end:
                raise ValueError(f"Split for {ticker} falls inside the outcome window")
        market_file = f"{key}-batch-hist.json"
        nasdaq = TRACK["nasdaq_closes"](raw[market_file], ticker)
        if (min(nasdaq), max(nasdaq), len(nasdaq)) != ("2020-11-27", end, 1152):
            raise ValueError(f"Daily price coverage differs for {ticker}")
        nasdaq = {day: (px * factor).quantize(CENT, rounding=ROUND_HALF_UP) for day, px in nasdaq.items()}
        checks = {day for symbol, day in originals if symbol == ticker and min(nasdaq) <= day <= end}
        if len(checks) < 4 or any(nasdaq.get(day) != originals[(ticker, day)] for day in checks):
            raise ValueError(f"Daily quote basis differs for {ticker}")
        isin = sid.removeprefix("ISIN:")
        if identity := spec.get("terminal13F"):
            mark = DIVIDENDS["REPLAY"]["terminal_13f"](raw, isin[2:-1], identity, forecast)
        else:
            mark = SHARED["terminal_nport"](fund, forecast, {isin})[isin]
        fill = found["fromExecution"]["entry"]
        if abs(mark - nasdaq[forecast]) > CENT or fill["session"] != entry or Decimal(str(fill["close"])) != originals[(ticker, entry)]:
            raise ValueError(f"Frozen entry or filed terminal mark differs for {ticker}")
        actions, matches = verified_cash(raw, ticker, spec, original["dividends"], nasdaq, plan["sources"],
                                         evidence["marketSource"], first, end)
        price_source = plan["sources"][market_file]["source"] if factor == 1 else evidence["marketSource"]

        def path(start, stop):
            return {"status": "filled", "entry": start, "actions": actions,
                    "endQuotes": {sid: quoted(stop, nasdaq[stop], price_source)}}

        found.update({"reason": None, "terminalClassCorroborated": True, "fromDecision": path(
            quoted(first, Decimal(str(decision["decisionPrice"])), "Frozen decision ledger"), forecast),
            "fromExecution": path(fill, end)})
        positions[ticker] = {"securityId": sid, "dividends": len(actions), "addedDividends": list(spec.get("addedDividends", {})),
                             "filedDividendPeriods": matches, "priceBasisFactor": str(factor)}
    return positions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "regular-distributions-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "continuing-control-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Distribution supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    anchors = {r["securityId"]: r for r in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "splits", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), policy["decisionQuote"]["revision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    xml, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(xml, evidence["terminalHoldingsSha256"])
    positions = add_paths(plan, raw, original, fund, evidence, anchors, dates)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["regularDistributionsSupplement"] = provenance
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
