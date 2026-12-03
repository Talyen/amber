"""Reconcile nominal dividend payments on the original June 2020 pilot selections."""

import argparse
from collections import defaultdict
from datetime import date, datetime, timezone
from decimal import Decimal
import gzip
import json
from pathlib import Path
import re
import runpy
import subprocess

CONTINUING = Path(__file__).with_name("valuation-research-pilot-continuing.py")
REPLAY = runpy.run_path(CONTINUING)
PILOT, STORE, SHARED = (REPLAY[key] for key in ("PILOT", "STORE", "SHARED"))
checked, checksum, archive = (REPLAY[key] for key in ("checked", "checksum", "archive"))
CENT = Decimal("0.01")


def study_date(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).date().isoformat()


def series(raw, ticker, exchange, factor=Decimal(1)):
    chart = json.loads(raw, parse_float=Decimal)["chart"]
    result, = chart["result"]
    meta = result["meta"]
    if (meta["symbol"], meta["currency"], meta["exchangeName"], meta["dataGranularity"], meta["exchangeTimezoneName"]) != (
            ticker, "USD", exchange, "1d", "America/New_York") or chart["error"] is not None:
        raise ValueError(f"Unexpected quote identity for {ticker}")
    actions = result.get("events", {})
    if set(actions) - {"dividends"}:
        raise ValueError(f"Unexpected noncash action in the secondary series for {ticker}")
    payments = {study_date(item["date"]): Decimal(item["amount"]) * factor for item in actions.get("dividends", {}).values()}
    if len(payments) != len(actions.get("dividends", {})) or any(value <= 0 for value in payments.values()):
        raise ValueError(f"Invalid dividend rows for {ticker}")
    quote, = result["indicators"]["quote"]
    days = [study_date(ts) for ts in result["timestamp"]]
    if len(days) != len(set(days)) or len(days) != len(quote["close"]) or len(days) != len(quote["volume"]):
        raise ValueError(f"Invalid daily series for {ticker}")
    closes = {day: (Decimal(price) * factor).quantize(CENT) for day, price, volume in zip(days, quote["close"], quote["volume"])
              if price is not None and price > 0 and volume is not None and volume > 0}
    return closes, payments


def issuer_periods(raw, issuer_id, market_cash, first_quote, last_quote, *, strict_first_filing=False):
    company = json.loads(raw, parse_float=Decimal)
    if company["cik"] != int(issuer_id):
        raise ValueError("Company Facts belong to another issuer")
    dividends = company["facts"].get("us-gaap", {})
    records, conflicts = {}, set()
    for tag in ("CommonStockDividendsPerShareCashPaid", "CommonStockDividendsPerShareDeclared"):
        rows = dividends.get(tag, {}).get("units", {}).get("USD/shares", [])
        for row in sorted(rows, key=lambda row: (row["filed"], row["accn"])):
            start, end = row.get("start", ""), row["end"]
            if row["form"] in ("10-K", "10-Q") and first_quote <= start <= end <= last_quote and end <= row["filed"]:
                key = (tag, start, end)
                first_filed = records.setdefault(key, row)
                if strict_first_filing and row["filed"] == first_filed["filed"] and row["val"] != first_filed["val"]:
                    conflicts.add(key)
    matches = {}
    for (tag, start, end), row in records.items():
        if (tag, start, end) in conflicts:
            continue
        amounts = {day: cash for day, cash in market_cash.items() if start <= day <= end}
        if amounts and abs(Decimal(row["val"]) - sum(amounts.values())) <= Decimal("0.0001"):
            match = {"tag": tag, "start": start, "end": end, "filed": row["filed"],
                     "accession": row["accn"], "totalUsdPerShare": str(row["val"])}
            for day in amounts:
                matches.setdefault(day, []).append(match)
    return {day: min(values, key=lambda row: (date.fromisoformat(row["end"]) - date.fromisoformat(row["start"]),
                                               row["filed"], row["accession"])) for day, values in matches.items()}


def issuer_paid_tables(raw, names, changes):
    dates = {}
    for name in names:
        parser = runpy.run_path(SHARED["ROWS"])["Rows"]()
        parser.feed(raw[name].decode("utf-8"))
        index, = [i for i, row in enumerate(parser.rows) if row == ["Date Declared", "Payment Date", "Dividend Per Share"] * 3]
        for row in parser.rows[index + 1:index + 5]:
            if len(row) != 9:
                raise ValueError(f"Unexpected dividend table in {name}")
            for i in (0, 3, 6):
                declared, paid = [datetime.strptime(d, "%m/%d/%y").date() for d in row[i:i + 2]]
                amount = Decimal(row[i + 2].removeprefix("$"))
                prior = dates.setdefault(paid, (declared, amount, name))
                if prior[:2] != (declared, amount):
                    raise ValueError(f"Conflicting dividend tables at {paid}")
    matches = {}
    used = set()
    for day, cash in changes.items():
        ex = date.fromisoformat(day)
        paid, = [paid for paid, (declared, amount, _) in dates.items()
                 if paid not in used and declared <= ex <= paid and 20 <= (paid - ex).days <= 45 and amount == cash]
        used.add(paid)
        declared, _, name = dates[paid]
        matches[day] = {"file": name, "declared": declared.isoformat(), "paid": paid.isoformat(),
                        "nominalUsdPerShare": str(cash)}
    return matches


def declaration_matches(raw, declarations, changes):
    visible = runpy.run_path(SHARED["VISIBLE"])["visible_blocks"]
    outcome = {}
    for day, spec in declarations.items():
        record = date.fromisoformat(spec["record"])
        delta = (record - date.fromisoformat(day)).days
        amount = Decimal(spec["amount"])
        contents = " ".join(visible(raw[spec["file"]]))
        if changes.get(day) != amount or not 0 <= delta <= 4 or not re.search(spec["pattern"], contents, re.IGNORECASE):
            raise ValueError(f"Confirmation of the declared dividend failed at {day} ({spec['file']})")
        outcome[day] = {"file": spec["file"], "record": spec["record"], "nominalUsdPerShare": spec["amount"]}
    return outcome


def quoted(session, close, source):
    return {"session": session, "close": float(close), "source": source}


def confirm_filing(raw, spec):
    visible = runpy.run_path(SHARED["VISIBLE"])["visible_blocks"]
    if not re.search(spec["pattern"], " ".join(visible(raw[spec["file"]])), re.IGNORECASE):
        raise ValueError(f"The shareholder action terms differ in {spec['file']}")


def add_paths(plan, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = [freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt")]
    anchors = {row["securityId"]: row for row in map(json.loads, checked(PILOT / "decision-v2/decisions.jsonl",
                                                                       manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    originals = defaultdict(list)
    revision = policy["decisionQuote"]["revision"]
    for name, digest in evidence["marketArtifacts"].items():
        originals[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), revision))
    prices = SHARED["quote_rows"](originals["closes"], "date")
    dividend_prices = SHARED["quote_rows"](originals["dividends"], "ex_date")
    original_cash = {(item["act_symbol"], item["ex_date"]): Decimal(item["amount"]) for item in originals["dividends"]}
    if len(original_cash) != len(originals["dividends"]):
        raise ValueError("Duplicate original archive cash rows")
    split_tickers = {item["act_symbol"] for item in originals["splits"] if decision <= item["ex_date"] <= portfolio_exit}
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    filings = checked(xml, evidence["terminalHoldingsSha256"])
    indexed = {row["securityId"]: row for row in evidence["rows"]}
    accepted, withheld = {}, {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        old, anchor = indexed[sid], anchors[sid]
        try:
            if (anchor["ticker"], anchor["issuerId"], old["ticker"], old["reason"]) != (
                    ticker, spec["issuerId"], ticker, "corporate-action-chain-unreviewed") or ticker in split_tickers:
                raise ValueError("The frozen identity or corporate action chain differs")
            basis = spec.get("postWindowSplit")
            if basis:
                confirm_filing(raw, basis)
                if not portfolio_exit < basis["effectiveDate"] or basis["factor"] < 2:
                    raise ValueError("The share-basis adjustment is outside its registered terms")
            for filing in spec.get("shareActionFilings", []):
                confirm_filing(raw, filing)
            closes, payments = series(raw[spec["series"]], ticker, spec["exchange"], Decimal(basis["factor"] if basis else 1))
            changes = {day: amount for day, amount in payments.items() if decision < day <= portfolio_exit}
            if not changes:
                raise ValueError("No cash payments were found")
            original = {day: amount for (symbol, day), amount in original_cash.items() if symbol == ticker}
            if any(changes.get(day) != amount for day, amount in original.items()):
                raise ValueError("Market sources disagree on a dividend session or nominal amount")
            declarations = declaration_matches(raw, spec.get("declarations", {}), changes)
            missing = sorted(changes.keys() - original.keys() - declarations.keys())
            if missing:
                raise ValueError("Uncorroborated dividend dates " + ", ".join(missing))
            if spec.get("paidTables"):
                support = issuer_paid_tables(raw, spec["paidTables"], changes)
            else:
                support = issuer_periods(raw[spec["facts"]], spec["issuerId"], payments, min(closes), max(closes))
                support.update(declarations)
            ref = {decision: Decimal(str(anchor["decisionPrice"])),
                   **{day: prices[(ticker, day)] for day in (entry, forecast_exit, portfolio_exit)}}
            fill = old["fromExecution"]["entry"]
            if any(closes.get(day) != val for day, val in ref.items()) or fill["session"] != entry or Decimal(
                    str(fill["close"])) != ref[entry]:
                raise ValueError("Independent endpoint prices or the frozen execution fill disagree")
            isin = sid.removeprefix("ISIN:")
            mark = SHARED["terminal_nport"](filings, forecast_exit, {isin})[isin]
            if abs(mark - ref[forecast_exit]) > CENT:
                raise ValueError("The filed terminal class does not corroborate the price")
            missing = sorted(changes.keys() - support.keys())
            if missing:
                raise ValueError("Issuer filings do not reconcile cash for " + ", ".join(missing))
            actions, audit = [], []
            for day, amount in sorted(changes.items()):
                reinvest = dividend_prices.get((ticker, day), prices.get((ticker, day)))
                secondary = closes.get(day)
                if reinvest is None or secondary is None or abs(secondary - reinvest) > Decimal("0.005"):
                    raise ValueError(f"Unreconciled positive-volume reinvestment close on {day}")
                attribution = support[day]
                source = plan["sources"][attribution.get("file", spec.get("facts"))]["source"]
                actions.append({"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                                "source": source, "reinvestAt": quoted(day, reinvest, evidence["marketSource"])})
                audit.append({"exDate": day, "amountUsdPerShare": str(amount), "issuerEvidence": attribution})
        except (ValueError, KeyError) as error:
            withheld[ticker] = str(error)
            continue

        def path(start, end):
            return {"status": "filled", "entry": start, "actions": actions,
                    "endQuotes": {sid: quoted(end, ref[end], evidence["marketSource"])}}

        old.update({"reason": None, "terminalClassCorroborated": True,
                    "fromDecision": path(quoted(decision, ref[decision], "Frozen decision ledger"), forecast_exit),
                    "fromExecution": path(fill, portfolio_exit)})
        accepted[ticker] = {"securityId": sid, "distributionSessions": len(audit), "payments": audit}
        if basis:
            accepted[ticker]["postWindowSplit"] = basis
    return accepted, withheld


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "dividend-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    prior = json.loads(checked(PILOT / "continuing-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the continuing wealth receipt")

    def read_object(reference):
        body = gzip.decompress(checked(STORE / reference["objectSha256"], reference["objectSha256"]))
        if checksum(body) != reference["rawSha256"]:
            raise ValueError("The archived source bytes differ")
        return json.loads(body)

    evidence = read_object(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcomes belong to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    accepted, withheld = add_paths(plan, raw, args.market, evidence, manifest, freeze, policy)
    if not accepted:
        raise ValueError("No dividend paths could be reconciled")
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["dividendSupplement"] = provenance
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
    scored = json.loads(score)
    prior_scores = read_object(prior["archives"]["score"])["strategies"]
    indexed = {row["securityId"]: row for row in scored["rows"]}
    for addition in accepted.values():
        row = indexed[addition["securityId"]]
        addition["decisionWealthGross"] = row["fromDecision"]["gross"]
        addition["executionWealthNet"] = row["fromExecution"]["net"]
        if addition["decisionWealthGross"] is None or addition["executionWealthNet"] is None:
            raise ValueError("A reconciled dividend path did not score")
    strategies, ranked = {}, set()
    for name, strategy in scored["strategies"].items():
        if strategy["intended"] != prior_scores[name]["intended"]:
            raise ValueError(f"Frozen portfolio weights changed for {name}")
        if name == "eligible-equal-weight":
            continue
        ranked.update(row["securityId"] for row in strategy["intended"])
        strategies[name] = {key: strategy[key] for key in ("observedWeight", "unresolvedWeight", "documentedNetGrowthBounds")}
        strategies[name]["newlyObservedWeight"] = strategy["observedWeight"] - prior_scores[name]["observedWeight"]
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": scored["coverage"], "selectedRankedSecurities": len(ranked),
               "unresolvedRankedSecurities": sum(indexed[sid]["fromExecution"]["status"] == "unresolved" for sid in ranked),
               "strategies": strategies, "reviewedAdditions": accepted, "withheld": withheld, "sourceObjects": refs,
               "sourceCodeSha256": {file.name: checksum(file.read_bytes()) for file in (
                   Path(__file__), CONTINUING, REPLAY["HELPERS"], SHARED["VISIBLE"], SHARED["ROWS"],
                   Path("scripts/valuation-research-outcomes.ts"), Path("scripts/valuation-research-wealth.ts"))},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
