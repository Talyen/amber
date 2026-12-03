"""Trace the same listed share through ticker and identifier changes."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess

CHILD_CASH = Path(__file__).with_name("valuation-research-pilot-child-cash.py")
REPLAY = runpy.run_path(CHILD_CASH)
PILOT, SHARED, DIVIDENDS, COMMON = (REPLAY[key] for key in ("PILOT", "SHARED", "DIVIDENDS", "COMMON"))
checked, checksum, archive, read_archive = (REPLAY[key] for key in ("checked", "checksum", "archive", "read_archive"))


def session(date):
    return datetime.strptime(date, "%m/%d/%Y").date().isoformat()


def usd(text):
    return Decimal(text.removeprefix("$").replace(",", ""))


def nasdaq_closes(raw, ticker):
    response = json.loads(raw)
    data = response["data"]
    if response["status"]["rCode"] != 200 or data["symbol"] != ticker:
        raise ValueError(f"Unexpected Nasdaq close series for {ticker}")
    rows = data["tradesTable"]["rows"]
    result = {session(row["date"]): usd(row["close"]) for row in rows if int(row["volume"].replace(",", "")) > 0}
    if len(result) != len(rows) or len(rows) != data["totalRecords"] or any(close <= 0 for close in result.values()):
        raise ValueError(f"Invalid Nasdaq close series for {ticker}")
    return result


def verify_exclusions(raw, spec, nominal):
    if not spec.get("vendorExclusions"):
        return
    document = json.loads(raw[spec["facts"]], parse_float=Decimal)
    if int(document["cik"]) != int(spec["issuerId"]):
        raise ValueError("Mismatched excluded cash issuer")
    filed = document["facts"]["us-gaap"]["CommonStockDividendsPerShareCashPaid"]["units"]["USD/shares"]
    for day, review in spec["vendorExclusions"].items():
        if "filedPeriod" not in review:
            continue
        start, end = review["filedPeriod"]
        amounts = [amount for date, amount in nominal.items() if start <= date <= end]
        total = sum(amounts)
        if not start <= day <= end or not amounts or not any(
                result.get("start") == start and result["end"] == end and result["form"] in ("10-K", "10-Q")
                and end <= result["filed"] and result["val"] == total for result in filed):
            raise ValueError(f"Excluded vendor cash is not reconciled to the filed payment total for {day}")


def reconstruct(plan, aliases, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = (freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    rows = {row["securityId"]: row for row in evidence["rows"]}
    inputs = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        inputs[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), policy["decisionQuote"]["revision"]))
    old_quotes = SHARED["quote_rows"](inputs["closes"], "date")
    ex_quotes = SHARED["quote_rows"](inputs["dividends"], "ex_date")
    sources = plan["sources"]
    positions = {}
    for ticker, spec in plan["positions"].items():
        identity = aliases[ticker]
        sid, new_ticker, change = (identity[key] for key in ("securityId", "ticker", "firstSession"))
        anchor, prior = anchors[sid], rows[sid]
        if (anchor["ticker"], anchor["issuerId"], prior["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Unexpected frozen identity for {ticker}")
        for filing in identity["filings"] + spec.get("filings", []):
            DIVIDENDS["confirm_filing"](raw, filing)
        if any(row["act_symbol"] == ticker for row in inputs["splits"]):
            raise ValueError(f"An archived split needs review for {ticker}")
        if spec.get("splitArchive"):
            split_rows = json.loads(raw[spec["splitArchive"]])["data"]
            if (split_rows["status"] != "success" or split_rows["rows"] or
                    [col["name"] for col in split_rows["columns"]] != ["act_symbol", "ex_date", "to_factor", "for_factor"]):
                raise ValueError(f"Ticker change has an unreviewed share action for {new_ticker}")
        daily, vendor = COMMON["series"](raw[spec["series"]], {**spec, "ticker": new_ticker})
        market_closes = nasdaq_closes(raw[spec["nasdaqCloses"]], new_ticker)
        mark = DIVIDENDS["REPLAY"]["terminal_13f"](raw, identity["terminalCusip"], identity["terminal13F"], forecast_exit)
        if abs(mark - market_closes[forecast_exit]) > Decimal("0.01"):
            raise ValueError(f"Filed terminal class does not match the exit for {new_ticker}")
        for day in (forecast_exit, portfolio_exit):
            REPLAY["match_price"](daily, market_closes[day], new_ticker, day)

        opening, fill = Decimal(str(anchor["decisionPrice"])), prior["fromExecution"]["entry"]
        if prior["fromExecution"]["status"] != "filled" or fill["session"] != entry or Decimal(str(fill["close"])) != old_quotes[(ticker, entry)]:
            raise ValueError(f"Frozen entry does not reconcile for {ticker}")
        REPLAY["match_price"](daily, opening, ticker, decision)
        REPLAY["match_price"](daily, old_quotes[(ticker, entry)], ticker, entry)
        for day in (change, identity.get("cusipEffective")):
            if day in market_closes:
                REPLAY["match_price"](daily, market_closes[day], new_ticker, day)
        if spec.get("preRenameLastClose"):
            hist = REPLAY["dolt"](raw[spec["preRenameLastClose"]], ["act_symbol", "date", "close", "volume"], ticker)
            day = max(d for d in daily if d < change)
            REPLAY["match_price"](daily, hist[day], ticker, day)

        nominal = dict(vendor)
        exclusions = spec.get("vendorExclusions", {})
        for day, exclusion in exclusions.items():
            if nominal.pop(day) != Decimal(exclusion["amount"]) or day > decision and "filedPeriod" not in exclusion:
                raise ValueError(f"Vendor cash exclusion differed from the registration for {new_ticker} on {day}")
        for day, filing in spec.get("declarations", {}).items():
            amount = Decimal(filing["amount"])
            if abs(nominal[day] - amount) > Decimal("0.0005"):
                raise ValueError(f"Declared cash cannot be matched on {day}")
            nominal[day] = amount
        verify_exclusions(raw, spec, nominal)
        cash = {day: amount for day, amount in nominal.items() if decision < day <= portfolio_exit}
        support = REPLAY["cash_support"](raw, {**spec, "ticker": new_ticker}, daily, nominal, decision, portfolio_exit)
        original = {row["ex_date"]: Decimal(row["amount"]) for row in inputs["dividends"] if row["act_symbol"] == ticker}
        if (original.keys() | set(spec.get("preRenameArchiveOmissions", []))) != {day for day in cash if day < change}:
            raise ValueError(f"Frozen cash inventory does not agree for {ticker}")
        if any(abs(cash[day] - value) > Decimal("0.0005") for day, value in original.items()):
            raise ValueError(f"Frozen nominal payments do not agree for {ticker}")
        if spec.get("cashArchive"):
            later = REPLAY["dolt"](raw[spec["cashArchive"]], ["act_symbol", "ex_date", "amount"], new_ticker)
            if later != {day: amount for day, amount in cash.items() if day >= change}:
                raise ValueError(f"Post-rename cash inventory does not agree for {new_ticker}")
        if spec.get("nasdaqCash"):
            response = json.loads(raw[spec["nasdaqCash"]])
            reported = {}
            for item in response["data"]["dividends"]["rows"]:
                day = session(item["exOrEffDate"])
                if decision < day <= portfolio_exit:
                    if (day in reported or item["type"] != "Cash" or item["currency"] != "USD" or
                            not day <= session(item["recordDate"]) <= session(item["paymentDate"])):
                        raise ValueError(f"Invalid Nasdaq dividend record for {new_ticker} on {day}")
                    reported[day] = usd(item["amount"])
            if response["status"]["rCode"] != 200 or reported != cash:
                raise ValueError(f"Nasdaq cash inventory does not agree for {new_ticker}")

        repairs = {}
        for day, item in spec.get("earlyClose", {}).items():
            body = raw[item["file"]]
            if b"<th>Close Price</th>" not in body:
                raise ValueError(f"Corroborating close column is missing for {new_ticker}")
            row, = [row for row in REPLAY["table"](body) if len(row) == 5 and row[0] == day]
            paid = datetime.strptime(row[1], "%Y-%m-%d").date().isoformat()
            if not paid > day or Decimal(row[2].removesuffix(" USD")) != cash[day]:
                raise ValueError(f"Corroborating close refers to a different dividend for {new_ticker}")
            repairs[day] = Decimal(row[4].removesuffix(" USD"))

        actions = []
        for day, amount in sorted(cash.items()):
            if (ticker, day) in ex_quotes:
                close, origin = ex_quotes[(ticker, day)], evidence["marketSource"]
                if day in market_closes:
                    REPLAY["match_price"](market_closes, close, ticker, day)
            elif day in market_closes:
                close, origin = market_closes[day], sources[spec["nasdaqCloses"]]["source"]
            else:
                close, origin = repairs[day], sources[spec["earlyClose"][day]["file"]]["source"]
            REPLAY["match_price"](daily, close, ticker, day)
            actions.append({"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                            "source": sources[support[day]]["source"], "reinvestAt": REPLAY["quoted"](day, close, origin)})

        def path(start, end):
            return {"status": "filled", "entry": start, "actions": actions, "endQuotes": {
                sid: REPLAY["quoted"](end, market_closes[end], sources[spec["nasdaqCloses"]]["source"])}}

        prior.update({"reason": None, "terminalClassCorroborated": True,
                      "fromDecision": path(REPLAY["quoted"](decision, opening, "Frozen decision ledger"), forecast_exit),
                      "fromExecution": path(fill, portfolio_exit)})
        positions[ticker] = {"securityId": sid, "terminalTicker": new_ticker, "firstSession": change,
                            "terminalCusip": identity["terminalCusip"], "filedTerminalMarkUsd": str(mark.quantize(Decimal("0.01"))),
                            "cashSessions": len(cash), "excludedVendorCashSessions": sorted(day for day in exclusions if decision < day <= portfolio_exit)}
    return positions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "ticker-continuity-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "child-cash-wealth-receipt.json", plan["priorReceiptSha256"]))
    review = json.loads(checked(PILOT / "share-action-wealth-receipt.json", plan["aliasReviewSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier evidence")
    raw, sources = SHARED["original_bytes"](args.sources, plan["sources"])
    evidence = read_archive(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    positions = reconstruct(plan, review["unresolvedAliases"], raw, args.market, evidence, manifest, freeze, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["tickerContinuitySupplement"] = provenance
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
        raise ValueError("The new outcome evidence changed other frozen holdings")
    for position in positions.values():
        row = indexed[position["securityId"]]
        for scope, key in (("fromDecision", "decisionWealth"), ("fromExecution", "executionWealth")):
            if row[scope]["status"] != "observed":
                raise ValueError("The verified ticker chain did not produce shareholder wealth")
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
