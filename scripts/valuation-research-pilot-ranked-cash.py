"""Complete selected continuing-share wealth paths from verified cash payments."""

import argparse
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess

TICKER_CONTINUITY = Path(__file__).with_name("valuation-research-pilot-ticker-continuity.py")
TRACK = runpy.run_path(TICKER_CONTINUITY)
PILOT, SHARED, DIVIDENDS, COMMON = (TRACK[key] for key in ("PILOT", "SHARED", "DIVIDENDS", "COMMON"))
checked, checksum, archive, read_archive = (TRACK[key] for key in ("checked", "checksum", "archive", "read_archive"))
match_price, quoted, cash_support = (TRACK["REPLAY"][key] for key in ("match_price", "quoted", "cash_support"))
ROUNDED_TICK = Decimal("0.0005")


def target_paid_cash(pdf, cash, first, last):
    text = subprocess.check_output(["pdftotext", "-layout", "-", "-"], input=pdf, stderr=subprocess.PIPE).decode()
    if "Dividend Payment History" not in text or "(as paid)" not in text:
        raise ValueError("Missing Target issuer payment schedule")
    records = []
    for match in re.finditer(r"^\s*\d{4}\s+[1-4]\s+([A-Z][a-z]+ \d{1,2}, \d{4})\s+"
                             r"([A-Z][a-z]+ \d{1,2}, \d{4})\s+Cash\s+\$(\d+\.\d{2})\b", text, re.MULTILINE):
        record, paid = (datetime.strptime(value, "%B %d, %Y").date() for value in match.groups()[:2])
        if first < record.isoformat() <= last:
            records.append((record, paid, Decimal(match[3])))
    records.sort()
    if len(records) != len(cash) or len({r[0] for r in records}) != len(records):
        raise ValueError("Target issuer and market payment counts disagree")
    for (day, amount), (record, paid, actual) in zip(sorted(cash.items()), records):
        if amount != actual or paid < record or not 0 <= (record - date.fromisoformat(day)).days <= 4:
            raise ValueError(f"Target issuer payment differs on {day}")


def verify_market_cash(raw, cash, decision, last):
    response = json.loads(raw)
    rows = response["data"]["dividends"]["rows"]
    observed = {}
    for row in rows:
        day = TRACK["session"](row["exOrEffDate"])
        if decision < day <= last:
            if day in observed or row["type"] != "Cash" or row["currency"] != "USD":
                raise ValueError(f"Ambiguous Nasdaq cash payment on {day}")
            observed[day] = TRACK["usd"](row["amount"])
    if response["status"]["rCode"] != 200 or observed != cash:
        raise ValueError("Nasdaq dividend inventory differs")


def resolve(plan, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = (freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    old_rows = {row["securityId"]: row for row in evidence["rows"]}
    market_rows = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        market_rows[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), policy["decisionQuote"]["revision"]))
    entries = SHARED["quote_rows"](market_rows["closes"], "date")
    ex_prices = SHARED["quote_rows"](market_rows["dividends"], "ex_date")
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    nport = checked(xml, evidence["terminalHoldingsSha256"])
    sources = plan["sources"]
    result = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        anchor, old = anchors[sid], old_rows[sid]
        if (anchor["ticker"], anchor["issuerId"], old["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Unexpected frozen holding for {ticker}")
        if any(row["act_symbol"] == ticker for row in market_rows["splits"]):
            raise ValueError(f"Unreviewed archive split for {ticker}")
        quotes, vendor_cash = COMMON["series"](raw[spec["series"]], {**spec, "ticker": ticker})
        published = TRACK["nasdaq_closes"](raw[spec["nasdaqCloses"]], ticker)
        holding = old["fromExecution"]
        fill = holding["entry"]
        if holding["status"] != "filled" or fill["session"] != entry or Decimal(str(fill["close"])) != entries[(ticker, entry)]:
            raise ValueError(f"Frozen execution price differs for {ticker}")
        opening = Decimal(str(anchor["decisionPrice"]))
        for day, value in {decision: opening, entry: entries[(ticker, entry)],
                           forecast_exit: published[forecast_exit], portfolio_exit: published[portfolio_exit]}.items():
            match_price(quotes, value, ticker, day)
        if spec.get("terminal13F"):
            mark = DIVIDENDS["REPLAY"]["terminal_13f"](raw, sid[7:-1], spec["terminal13F"], forecast_exit)
            terminal_source = "State Street Form 13F"
        else:
            isin = sid.removeprefix("ISIN:")
            mark = SHARED["terminal_nport"](nport, forecast_exit, {isin})[isin]
            terminal_source = "SPY Form N-PORT"
        if abs(mark - published[forecast_exit]) > Decimal("0.01"):
            raise ValueError(f"Filed class and terminal price disagree for {ticker}")

        nominal = dict(vendor_cash)
        if amount := spec.get("regularCash"):
            precise = Decimal(amount)
            if any(abs(paid - precise) > ROUNDED_TICK for paid in nominal.values()):
                raise ValueError(f"Unexpected amount in {ticker}'s regular payment series")
            nominal = dict.fromkeys(nominal, precise)
        cash = {day: amount for day, amount in nominal.items() if decision < day <= portfolio_exit}
        old_cash = {row["ex_date"]: Decimal(row["amount"]) for row in market_rows["dividends"] if row["act_symbol"] == ticker}
        omissions = set(spec.get("archiveOmissions", []))
        if (old_cash.keys() | omissions != cash.keys() or old_cash.keys() & omissions or
                any(abs(amount - cash[day]) > ROUNDED_TICK for day, amount in old_cash.items())):
            raise ValueError(f"Unreviewed dividend archive difference for {ticker}")
        if "issuerSchedule" in spec:
            schedule = spec["issuerSchedule"]
            target_paid_cash(raw[schedule], cash, decision, portfolio_exit)
            support = dict.fromkeys(cash, schedule)
        else:
            support = cash_support(raw, {**spec, "ticker": ticker}, quotes, nominal, decision, portfolio_exit)
        if "nasdaqCash" in spec:
            verify_market_cash(raw[spec["nasdaqCash"]], cash, decision, portfolio_exit)

        actions = []
        for day, amount in sorted(cash.items()):
            if (ticker, day) in ex_prices:
                close, origin = ex_prices[(ticker, day)], evidence["marketSource"]
                if day in published:
                    match_price(published, close, ticker, day)
            else:
                close, origin = published[day], sources[spec["nasdaqCloses"]]["source"]
            match_price(quotes, close, ticker, day)
            actions.append({"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                            "source": sources[support[day]]["source"], "reinvestAt": quoted(day, close, origin)})

        def path(start, end):
            return {"status": "filled", "entry": start, "actions": actions, "endQuotes": {
                sid: quoted(end, published[end], sources[spec["nasdaqCloses"]]["source"])}}

        old.update({"reason": None, "terminalClassCorroborated": True,
                    "fromDecision": path(quoted(decision, opening, "Frozen decision ledger"), forecast_exit),
                    "fromExecution": path(fill, portfolio_exit)})
        result[ticker] = {"securityId": sid, "cashSessions": len(cash), "supplementalExDates": sorted(omissions),
                          "filedTerminalSource": terminal_source, "filedTerminalMarkUsd": str(mark.quantize(Decimal("0.01")))}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "ranked-cash-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "ticker-continuity-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier evidence")
    raw, sources = SHARED["original_bytes"](args.sources, plan["sources"])
    evidence = read_archive(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    positions = resolve(plan, raw, args.market, evidence, manifest, freeze, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["rankedCashSupplement"] = provenance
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
    previous = read_archive(prior["archives"]["score"])
    indexed = {row["securityId"]: row for row in report["rows"]}
    previous_rows = {row["securityId"]: row for row in previous["rows"]}
    if (indexed.keys() != previous_rows.keys() or {sid for sid in indexed if indexed[sid] != previous_rows[sid]}
            != {item["securityId"] for item in positions.values()}):
        raise ValueError("The supplement changed other frozen holdings")
    for position in positions.values():
        row = indexed[position["securityId"]]
        for scope, key in (("fromDecision", "decisionWealth"), ("fromExecution", "executionWealth")):
            if row[scope]["status"] != "observed":
                raise ValueError("The verified cash evidence did not produce shareholder wealth")
            position[key] = {basis: row[scope][basis] for basis in ("net", "gross")}
    ranked, strategies = set(), {}
    for name, strategy in report["strategies"].items():
        before = previous["strategies"][name]
        if strategy["intended"] != before["intended"]:
            raise ValueError(f"Frozen weights changed for {name}")
        if name == "eligible-equal-weight":
            continue
        ranked.update(order["securityId"] for order in strategy["intended"])
        strategies[name] = {key: strategy[key] for key in ("observedWeight", "unresolvedWeight", "documentedNetGrowthBounds")}
        strategies[name]["newlyObservedWeight"] = strategy["observedWeight"] - before["observedWeight"]
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "positions": positions,
               "unresolvedRankedSecurities": sum(indexed[sid]["fromExecution"]["status"] == "unresolved" for sid in ranked),
               "strategies": strategies, "sourceObjects": sources,
               "sourceCodeSha256": {**prior["sourceCodeSha256"], Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
