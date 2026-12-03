"""Replay share exchanges and distributions using original holder entitlements."""

import argparse
from collections import defaultdict
from datetime import date
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess

ISSUER_CASH = Path(__file__).with_name("valuation-research-pilot-issuer-cash.py")
REPLAY = runpy.run_path(ISSUER_CASH)
PILOT, SHARED, DIVIDENDS, TRACK, COMMON = (REPLAY[key] for key in ("PILOT", "SHARED", "DIVIDENDS", "TRACK", "COMMON"))
checked, checksum, archive, read_archive, match_price, quoted = (
    REPLAY[key] for key in ("checked", "checksum", "archive", "read_archive", "match_price", "quoted"))


def original_dividends(raw, spec):
    if b"<th>Close Price</th>" not in raw:
        raise ValueError("The published dividend table does not identify the raw close")
    prices, amounts = {}, {}
    for row in TRACK["REPLAY"]["table"](raw):
        if len(row) != 5 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", row[0]):
            continue
        day, paid, value, _, close = row
        if day in amounts or date.fromisoformat(paid) < date.fromisoformat(day):
            raise ValueError(f"Invalid published dividend for {spec['ticker']} on {day}")
        amounts[day] = Decimal(value.split()[0])
        if close.endswith(" USD"):
            prices[day] = Decimal(close.removesuffix(" USD"))
    return prices, amounts


def archived_closes(raw):
    return {row[0]: Decimal(row[4]) for row in TRACK["REPLAY"]["table"](raw)
            if len(row) == 8 and re.fullmatch(r"\d{4}-\d{2}-\d{2}", row[0]) and int(row[6].replace(",", "")) > 0}


def cash_actions(sid, cash, prices, source, quote_sources):
    return [{"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
             "source": source(day), "reinvestAt": quoted(day, prices[day], quote_sources[day])}
            for day, amount in sorted(cash.items())]


def reconstruct(plan, pfe_table, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = (freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    rows = {row["securityId"]: row for row in evidence["rows"]}
    inputs = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        inputs[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), policy["decisionQuote"]["revision"]))
    archive_close = SHARED["quote_rows"](inputs["closes"], "date")
    archive_ex = SHARED["quote_rows"](inputs["dividends"], "ex_date")
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    nport = checked(xml, evidence["terminalHoldingsSha256"])
    sources = plan["sources"]
    terminal_source = DIVIDENDS["REPLAY"]["terminal_13f"]
    confirm_filing = DIVIDENDS["confirm_filing"]
    series = COMMON["COMMON"]["series"]
    positions = {}
    for ticker, spec in plan["positions"].items():
        sid, event, new = spec["securityId"], spec["event"], spec["child"]
        effective, child_id, child_symbol = event["session"], new["securityId"], new["ticker"]
        anchor, old = anchors[sid], rows[sid]
        if (anchor["ticker"], anchor["issuerId"], old["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Unexpected frozen holding for {ticker}")
        if any(row["act_symbol"] == ticker for row in inputs["splits"]):
            raise ValueError(f"Unexpected recorded split for {ticker}")
        for filing in event["filings"] + spec.get("filings", []):
            confirm_filing(raw, filing)
        fill = old["fromExecution"]["entry"]
        if old["fromExecution"]["status"] != "filled" or fill["session"] != entry or Decimal(str(fill["close"])) != archive_close[(ticker, entry)]:
            raise ValueError(f"Frozen fill does not reconcile for {ticker}")
        opening = Decimal(str(anchor["decisionPrice"]))
        child_quotes, vendor_child_cash = series(raw[new["series"]], new)
        published_child = TRACK["nasdaq_closes"](raw[new["nasdaqCloses"]], child_symbol)
        first_child = event["firstChildSession"]
        comparison = event.get("firstCorroboratedChildClose", first_child)
        if first_child not in child_quotes or comparison < first_child or comparison != min(
                day for day in published_child if day >= first_child):
            raise ValueError(f"Unexpected first daily quotes for {child_symbol}")
        for session in (comparison, forecast_exit, portfolio_exit):
            match_price(child_quotes, published_child[session], child_symbol, session)
        mark = terminal_source(raw, new["cusip"], new["terminal13F"], forecast_exit)
        if abs(mark - published_child[forecast_exit]) > Decimal("0.01"):
            raise ValueError(f"Filed terminal value differs for {child_symbol}")
        child_cash = {day: amount for day, amount in vendor_child_cash.items() if effective < day <= portfolio_exit}
        child_support = COMMON["cash_support"](raw, new, child_quotes, vendor_child_cash, effective, portfolio_exit)
        if new.get("nasdaqCash"):
            COMMON["verify_market_cash"](raw[new["nasdaqCash"]], child_cash, effective, portfolio_exit)
        for day in child_cash:
            match_price(child_quotes, published_child[day], child_symbol, day)

        parent_cash = {r["ex_date"]: Decimal(r["amount"]) for r in inputs["dividends"] if r["act_symbol"] == ticker}
        parent_px = {day: archive_ex[(ticker, day)] for day in parent_cash if (ticker, day) in archive_ex}
        price_origins = dict.fromkeys(parent_px, evidence["marketSource"])
        parent_end = {}
        if event["type"] == "distribution":
            pfe_quotes, pfe_cash = series(raw[spec["series"]], {**spec, "ticker": ticker})
            approved = {day: Decimal(amount) for day, record, payment, amount in pfe_table["rows"]
                        if day <= record <= payment and decision < day <= portfolio_exit}
            market_cash = {day for day in pfe_cash if decision < day <= portfolio_exit}
            if len(approved) != len(pfe_table["rows"]) or approved.keys() != parent_cash.keys() or approved.keys() != market_cash:
                raise ValueError("Pfizer's issuer cash inventory differs")
            factor = Decimal(spec["vendorBasisFactor"])
            for day, amount in approved.items():
                stored = amount / factor if day in spec["archiveBasisBeforeDistribution"] else amount
                if abs(stored - parent_cash[day]) > Decimal("0.00001") or abs(amount - pfe_cash[day]) > Decimal("0.00001"):
                    raise ValueError(f"Pfizer cash amount differs on {day}")
                match_price(pfe_quotes, parent_px[day], ticker, day)
            parent_cash = approved
            published = TRACK["nasdaq_closes"](raw[spec["nasdaqCloses"]], ticker)
            for day, price in {decision: opening, entry: archive_close[(ticker, entry)],
                               forecast_exit: published[forecast_exit], portfolio_exit: published[portfolio_exit]}.items():
                match_price(pfe_quotes, price, ticker, day)
            for day in parent_cash.keys() & published.keys():
                match_price(published, parent_px[day], ticker, day)
            pfe_mark = SHARED["terminal_nport"](nport, forecast_exit, {sid[5:]})[sid[5:]]
            if abs(pfe_mark - published[forecast_exit]) > Decimal("0.01"):
                raise ValueError("Pfizer terminal class differs from the original common shares")
            parent_end = {day: quoted(day, published[day], sources[spec["nasdaqCloses"]]["source"])
                          for day in (forecast_exit, portfolio_exit)}
            parent_support = dict.fromkeys(parent_cash, pfe_table["source"])
        else:
            independent = archived_closes(raw[spec["listedCloses"]])
            if max(independent) != event["lastParentSession"] or event["lastParentSession"] >= event["firstChildSession"]:
                raise ValueError(f"Last quoted session does not match the filed switch for {ticker}")
            if spec.get("parentHistoryOnChildSeries"):
                for day, quote in {decision: opening, entry: archive_close[(ticker, entry)],
                                   event["lastParentSession"]: independent[event["lastParentSession"]]}.items():
                    match_price(child_quotes, quote, ticker, day)
                quoted_cash = vendor_child_cash
                parent_support = COMMON["cash_support"](raw, {**spec, "ticker": ticker}, child_quotes, quoted_cash, decision, effective)
                for day in parent_cash:
                    match_price(child_quotes, parent_px[day], ticker, day)
            else:
                offer = TRACK["REPLAY"]["table"](raw[spec["decisionPriceFiling"]])
                value, = [r[4] for r in offer if len(r) == 5 and r[1] == "06/30/2020" and r[0] == "04/01/2020"]
                if TRACK["usd"](value) != opening:
                    raise ValueError("The filed quarterly close differs from the Pioneer decision mark")
                paid_prices, quoted_cash = original_dividends(raw[spec["parentCashSeries"]], {**spec, "ticker": ticker})
                parent_support = COMMON["cash_support"](raw, {**spec, "ticker": ticker},
                                                        {**paid_prices, decision: opening, effective: independent[event["lastParentSession"]]},
                                                        quoted_cash, decision, effective)
                recovered = spec["missingReinvestment"]
                for filing in recovered["filingChecks"]:
                    confirm_filing(raw, filing)
                filed_prices = TRACK["REPLAY"]["table"](raw[recovered["file"]])
                price, = [Decimal(r[2]) for r in filed_prices if len(r) == 3 and r[:2] == [
                    "Pioneer Natural Resources Company", "PXD UN Equity"]]
                missing_day = recovered["session"]
                if missing_day in parent_px or paid_prices[missing_day] != price:
                    raise ValueError("Pioneer reinvestment repair does not match the filed quote")
                parent_px[missing_day] = price
                price_origins[missing_day] = sources[recovered["file"]]["source"]
                for day, close in parent_px.items():
                    if day in independent:
                        match_price(independent, close, ticker, day)
                    else:
                        match_price(paid_prices, close, ticker, day)
            observed_cash = {day: amount for day, amount in quoted_cash.items() if decision < day <= effective}
            if observed_cash != parent_cash:
                raise ValueError(f"Predecessor cash inventory differs for {ticker}")
            parent_support = {day: sources[file]["source"] for day, file in parent_support.items()}

        actions = cash_actions(sid, parent_cash, parent_px, parent_support.__getitem__, price_origins)
        action = {"securityId": sid, "session": effective, "source": sources[event["filings"][0]["file"]]["source"]}
        ratio = float(Decimal(event["sharesPerOld"]))
        if event["type"] == "distribution":
            action.update(type="distribution", childId=child_id, sharesPerParent=ratio)
        else:
            action.update(type="exit", successor={"securityId": child_id, "sharesPerOld": ratio})
        actions.append(action)
        child_source = sources[new["nasdaqCloses"]]["source"]
        actions.extend(cash_actions(child_id, child_cash, published_child,
                       lambda day: sources[child_support[day]]["source"], dict.fromkeys(child_cash, child_source)))
        actions.sort(key=lambda item: item["session"])

        def path(start, end):
            terminal = {child_id: quoted(end, published_child[end], child_source)}
            if parent_end:
                terminal[sid] = parent_end[end]
            return {"status": "filled", "entry": start, "actions": actions, "endQuotes": terminal}

        old.update({"reason": None, "terminalClassCorroborated": True,
                    "fromDecision": path(quoted(decision, opening, "Frozen decision ledger"), forecast_exit),
                    "fromExecution": path(fill, portfolio_exit)})
        positions[ticker] = {"securityId": sid, "childSecurityId": child_id, "childTicker": child_symbol,
                            "eventType": event["type"], "effectiveSession": effective, "shareRatio": event["sharesPerOld"],
                            "predecessorOrParentCashSessions": len(parent_cash), "childCashSessions": len(child_cash)}
    return positions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "replacement-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "issuer-cash-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier evidence")
    pfe_table = json.loads(checked(PILOT / "pfizer-dividend-table.json", plan["pfizerTableSha256"]))
    if (pfe_table["schemaVersion"], pfe_table["ticker"], pfe_table["columns"]) != (
            1, "PFE", ["exDate", "recordDate", "paymentDate", "nominalUsdPerShare"]):
        raise ValueError("Unexpected Pfizer issuer dividend table")
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    evidence = read_archive(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    positions = reconstruct(plan, pfe_table, raw, args.market, evidence, manifest, freeze, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["replacementSupplement"] = provenance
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
    old = {row["securityId"]: row for row in previous["rows"]}
    if (indexed.keys() != old.keys() or {sid for sid in indexed if indexed[sid] != old[sid]}
            != {item["securityId"] for item in positions.values()}):
        raise ValueError("The replacements changed other frozen holdings")
    for position in positions.values():
        row = indexed[position["securityId"]]
        for scope, key in (("fromDecision", "decisionWealth"), ("fromExecution", "executionWealth")):
            if row[scope]["status"] != "observed":
                raise ValueError("The verified replacement did not produce shareholder wealth")
            position[key] = {basis: row[scope][basis] for basis in ("net", "gross")}
    ranked, strategies = set(), {}
    for name, strategy in report["strategies"].items():
        baseline = previous["strategies"][name]
        if strategy["intended"] != baseline["intended"]:
            raise ValueError(f"Frozen weights changed for {name}")
        if name == "eligible-equal-weight":
            continue
        ranked.update(order["securityId"] for order in strategy["intended"])
        strategies[name] = {key: strategy[key] for key in ("observedWeight", "unresolvedWeight", "documentedNetGrowthBounds")}
        strategies[name]["newlyObservedWeight"] = strategy["observedWeight"] - baseline["observedWeight"]
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "positions": positions,
               "unresolvedRankedSecurities": sum(indexed[sid]["fromExecution"]["status"] == "unresolved" for sid in ranked),
               "strategies": strategies, "sourceObjects": refs,
               "sourceCodeSha256": {**prior["sourceCodeSha256"], Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
