"""Use published issuer schedules to reconcile continuing-share cash and price differences."""

import argparse
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess

RANKED = Path(__file__).with_name("valuation-research-pilot-ranked-cash.py")
COMMON = runpy.run_path(RANKED)
PILOT, SHARED, DIVIDENDS, TRACK = (COMMON[key] for key in ("PILOT", "SHARED", "DIVIDENDS", "TRACK"))
checked, checksum, archive, read_archive, match_price, quoted = (
    COMMON[key] for key in ("checked", "checksum", "archive", "read_archive", "match_price", "quoted"))
ROUNDING = Decimal("0.0005")


def ppl_paid_cash(pdf):
    text = subprocess.check_output(["pdftotext", "-layout", "-", "-"], input=pdf, stderr=subprocess.PIPE).decode()
    if "PPL Corporation Common Stock Cash Dividend" not in text or "Historical Dividend Rates are NOT adjusted" not in text:
        raise ValueError("Unexpected PPL issuer payment schedule")
    return [(TRACK["session"](r), TRACK["session"](p), amount, None)
            for r, p, amount in re.findall(
                r"^[ \t]*(?:20\d{2}[ \t]+)?\d+[ \t]+(\d{1,2}/\d{1,2}/20\d{2})[ \t]+"
                r"(\d{1,2}/\d{1,2}/20\d{2})[ \t]+\$(\d+\.\d{4})\b", text, re.MULTILINE)]


def reconcile_schedule(rows, vendor, quotes, nasdaq, first, last):
    cutoff = (date.fromisoformat(last) + timedelta(days=4)).isoformat()
    components = {}
    for record, payment, amount, stated_ex in rows:
        if not first <= record <= cutoff:
            continue
        if payment < record or Decimal(amount) <= 0:
            raise ValueError(f"Invalid published dividend on {record}")
        item = components.setdefault(record, {"recordDate": record, "payment": payment, "publishedEx": stated_ex, "components": []})
        if item["payment"] != payment or item["publishedEx"] != stated_ex or amount in item["components"]:
            raise ValueError(f"Ambiguous published dividend on {record}")
        item["components"].append(amount)
    confirmed, differences = {}, {}
    for record, item in sorted(components.items()):
        total = sum(map(Decimal, item["components"]))
        days = [day for day, amount in vendor.items() if abs(total - amount) <= ROUNDING
                and 0 <= (date.fromisoformat(record) - date.fromisoformat(day)).days <= 4]
        if len(days) != 1 or days[0] in confirmed:
            raise ValueError(f"Published payout did not identify one market ex-date near {record}")
        day, = days
        stated = item["publishedEx"]
        if stated and stated != day and (stated in quotes or stated in nasdaq):
            raise ValueError(f"Issuer and market reported different trading sessions for ex-date {day}")
        if first < day <= last:
            confirmed[day] = (total, item)
            if stated and day != stated:
                differences[day] = stated
    if confirmed.keys() != {day for day in vendor if first < day <= last}:
        raise ValueError("Issuer schedule does not cover all cash actions in the frozen holding period")
    return confirmed, differences


def corroborated_close(raw, spec, amount, day):
    digrin = raw[spec["exDateCloseTable"]]
    if b"<th>Close Price</th>" not in digrin:
        raise ValueError("Expected the unadjusted ex-date close column")
    row, = [row for row in TRACK["REPLAY"]["table"](digrin) if len(row) == 5 and row[0] == day]
    price = Decimal(row[4].removesuffix(" USD"))
    if row[1] != spec["paymentDate"] or Decimal(row[2].removesuffix(" USD")) != amount:
        raise ValueError("Published price refers to a different cash payment")
    market = raw[spec["marketCrossCheck"]].decode()
    year = date.fromisoformat(day).year
    block, = re.findall(rf"<th[^>]*>\s*{year}\s*</th>(.*?)(?=<th[^>]*>\s*\d{{4}}\s*</th>|\Z)", market, re.DOTALL)
    session = date.fromisoformat(day)
    paid = date.fromisoformat(spec["paymentDate"])
    market_row, = [row for row in TRACK["REPLAY"]["table"](block.encode())
                   if len(row) == 7 and row[1].startswith(f"{session:%b %d}") and row[4].startswith(f"{paid:%b %d}")]
    if TRACK["usd"](market_row[2]) != price or TRACK["usd"](market_row[5]) != amount:
        raise ValueError("The two published ex-date records disagree")
    return price


def resolve(plan, schedules, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = (freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    all_rows = {row["securityId"]: row for row in evidence["rows"]}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        original[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), policy["decisionQuote"]["revision"]))
    entries = SHARED["quote_rows"](original["closes"], "date")
    old_ex = SHARED["quote_rows"](original["dividends"], "ex_date")
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    nport = checked(xml, evidence["terminalHoldingsSha256"])
    notes = {}
    sources = plan["sources"]
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        anchor, row = anchors[sid], all_rows[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Unexpected frozen holding for {ticker}")
        if any(r["act_symbol"] == ticker for r in original["splits"]):
            raise ValueError(f"Unexpected split in the original archive for {ticker}")
        quotes, vendor = COMMON["COMMON"]["series"](raw[spec["series"]], {**spec, "ticker": ticker})
        nasdaq = TRACK["nasdaq_closes"](raw[spec["nasdaqCloses"]], ticker)
        mark = (DIVIDENDS["REPLAY"]["terminal_13f"](raw, sid[7:-1], spec["terminal13F"], forecast_exit)
                if "terminal13F" in spec else SHARED["terminal_nport"](nport, forecast_exit, {sid[5:]})[sid[5:]])
        if abs(mark - nasdaq[forecast_exit]) > Decimal("0.01"):
            raise ValueError(f"Filed class and terminal price disagree for {ticker}")
        fill = row["fromExecution"]["entry"]
        if row["fromExecution"]["status"] != "filled" or fill["session"] != entry or Decimal(str(fill["close"])) != entries[(ticker, entry)]:
            raise ValueError(f"Frozen fill differs for {ticker}")
        opening = Decimal(str(anchor["decisionPrice"]))
        for day, value in {decision: opening, entry: entries[(ticker, entry)],
                           forecast_exit: nasdaq[forecast_exit], portfolio_exit: nasdaq[portfolio_exit]}.items():
            match_price(quotes, value, ticker, day)
        if "issuerTable" in spec:
            source = schedules[ticker]["source"]
            table = schedules[ticker]["rows"]
        elif "issuerPdf" in spec:
            name = spec["issuerPdf"]
            source, table = sources[name]["source"], ppl_paid_cash(raw[name])
        else:
            table = None
            source = sources[spec["facts"]]["source"]
        if table is not None:
            matched, date_notes = reconcile_schedule(table, vendor, quotes, nasdaq, decision, portfolio_exit)
            cash = {day: amount for day, (amount, _) in matched.items()}
        else:
            cash = {day: amt for day, amt in vendor.items() if decision < day <= portfolio_exit}
            COMMON["cash_support"](raw, {**spec, "ticker": ticker}, quotes, vendor, decision, portfolio_exit)
            COMMON["verify_market_cash"](raw[spec["nasdaqCash"]], cash, decision, portfolio_exit)
            matched, date_notes = {}, {}
        prior = {r["ex_date"]: Decimal(r["amount"]) for r in original["dividends"] if r["act_symbol"] == ticker}
        omissions, partial = set(spec.get("archiveOmissions", [])), spec.get("archivePartialCash", {})
        if (prior.keys() | omissions != cash.keys() or prior.keys() & omissions or
                set(partial) != {day for day, amount in prior.items() if abs(amount - cash[day]) > ROUNDING}):
            raise ValueError(f"Unexpected difference in archived dividends for {ticker}")
        for day, change in partial.items():
            amount, item = matched[day]
            if (prior[day] != Decimal(change["archivedUsd"]) or amount != Decimal(change["totalUsd"]) or
                    item["recordDate"] != change["recordDate"] or item["payment"] != change["paymentDate"]):
                raise ValueError(f"Unexpected partial archived cash for {ticker} on {day}")
        actions = []
        for day, amount in sorted(cash.items()):
            correction = spec.get("archiveCloseCorrection", {}).get(day)
            if correction:
                close = corroborated_close(raw, correction, amount, day)
                if close != Decimal(correction["verifiedUsd"]) or old_ex[(ticker, day)] != Decimal(correction["archivedUsd"]):
                    raise ValueError(f"Unexpected close correction for {ticker} on {day}")
                origin = sources[correction["exDateCloseTable"]]["source"]
            elif (ticker, day) in old_ex:
                close, origin = old_ex[(ticker, day)], evidence["marketSource"]
            else:
                close, origin = nasdaq[day], sources[spec["nasdaqCloses"]]["source"]
            match_price(quotes, close, ticker, day)
            if day in nasdaq:
                match_price(nasdaq, close, ticker, day)
            actions.append({"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                            "source": source, "reinvestAt": quoted(day, close, origin)})

        def path(start, end):
            return {"status": "filled", "entry": start, "actions": actions, "endQuotes": {
                sid: quoted(end, nasdaq[end], sources[spec["nasdaqCloses"]]["source"])}}

        row.update({"reason": None, "terminalClassCorroborated": True,
                    "fromDecision": path(quoted(decision, opening, "Frozen decision ledger"), forecast_exit),
                    "fromExecution": path(fill, portfolio_exit)})
        notes[ticker] = {"securityId": sid, "cashSessions": len(cash), "supplementalExDates": sorted(omissions),
                         "nonTradingIssuerExDates": date_notes, "archivePartialCash": partial,
                         "archiveCloseCorrection": spec.get("archiveCloseCorrection", {}),
                         "filedTerminalMarkUsd": str(mark.quantize(Decimal("0.01")))}
    return notes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "issuer-cash-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    previous_receipt = json.loads(checked(PILOT / "ranked-cash-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or previous_receipt["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier evidence")
    schedule = json.loads(checked(PILOT / "issuer-dividend-tables.json", plan["issuerTablesSha256"]))
    if schedule["schemaVersion"] != 1 or schedule["columns"] != ["recordDate", "paymentDate", "nominalUsdPerShare", "publishedExDate"]:
        raise ValueError("Unexpected issuer dividend table layout")
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    evidence = read_archive(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    positions = resolve(plan, schedule["schedules"], raw, args.market, evidence, manifest, freeze, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["issuerCashSupplement"] = provenance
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
    previous = read_archive(previous_receipt["archives"]["score"])
    indexed = {row["securityId"]: row for row in report["rows"]}
    old = {row["securityId"]: row for row in previous["rows"]}
    if (indexed.keys() != old.keys() or {sid for sid in indexed if indexed[sid] != old[sid]}
            != {item["securityId"] for item in positions.values()}):
        raise ValueError("Issuer cash evidence changed other frozen holdings")
    for position in positions.values():
        row = indexed[position["securityId"]]
        for scope, key in (("fromDecision", "decisionWealth"), ("fromExecution", "executionWealth")):
            if row[scope]["status"] != "observed":
                raise ValueError("The verified cash evidence did not produce shareholder wealth")
            position[key] = {basis: row[scope][basis] for basis in ("net", "gross")}
    ranked, strategies = set(), {}
    for name, strategy in report["strategies"].items():
        prior = previous["strategies"][name]
        if strategy["intended"] != prior["intended"]:
            raise ValueError(f"Frozen weights changed for {name}")
        if name == "eligible-equal-weight":
            continue
        ranked.update(order["securityId"] for order in strategy["intended"])
        strategies[name] = {key: strategy[key] for key in ("observedWeight", "unresolvedWeight", "documentedNetGrowthBounds")}
        strategies[name]["newlyObservedWeight"] = strategy["observedWeight"] - prior["observedWeight"]
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "positions": positions,
               "unresolvedRankedSecurities": sum(indexed[sid]["fromExecution"]["status"] == "unresolved" for sid in ranked),
               "strategies": strategies, "sourceObjects": refs,
               "sourceCodeSha256": {**previous_receipt["sourceCodeSha256"], Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
