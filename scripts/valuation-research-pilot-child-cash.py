"""Follow the original AT&T and BorgWarner holders through their distributions."""

import argparse
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess

SHARE_ACTIONS = Path(__file__).with_name("valuation-research-pilot-share-actions.py")
COMMON = runpy.run_path(SHARE_ACTIONS)
DIVIDENDS, PILOT, SHARED = (COMMON[key] for key in ("DIVIDENDS", "PILOT", "SHARED"))
checked, checksum, archive, quoted = (COMMON[key] for key in ("checked", "checksum", "archive", "quoted"))
read_archive = COMMON["COMMON"]["read_archive"]
HALF_CENT = Decimal("0.005")


def table(raw):
    parser = runpy.run_path(SHARED["ROWS"])["Rows"]()
    parser.feed(raw.decode("utf-8"))
    return parser.rows


def att_issuer_cash(raw, dates, first, last):
    records = []
    # Some published date cells appear outside a well-formed table row.
    cells = r"<td>\s*(\d{2}-\d{2}-\d{2})\s*</td>\s*"
    for paid_text, record_text, amount in re.findall(cells * 2 + r"<td>\s*\$(\d+\.\d+)\s*</td>", raw.decode("utf-8")):
        paid, record = (datetime.strptime(value, "%m-%d-%y").date() for value in (paid_text, record_text))
        if date.fromisoformat(first) <= record <= date.fromisoformat(last):
            records.append((record, paid, Decimal(amount)))
    records.sort()
    if len(records) != len(dates):
        raise ValueError("The issuer cash schedule and ex-date counts disagree for AT&T")
    amounts = {}
    for day, (record, paid, amount) in zip(dates, records):
        if not 0 <= (record - date.fromisoformat(day)).days <= 5 or paid < record or amount <= 0:
            raise ValueError(f"AT&T issuer cash does not match the ex-date {day}")
        amounts[day] = amount
    return amounts


def dolt(raw, columns, ticker):
    body = json.loads(raw)["data"]
    if body["status"] != "success" or [col["name"] for col in body["columns"]] != columns:
        raise ValueError(f"Unexpected archived {ticker} table")
    result = {}
    for symbol, day, amount, *volume in body["rows"]:
        if symbol != ticker or day in result or not amount or Decimal(amount) <= 0 or volume and int(volume[0]) <= 0:
            raise ValueError(f"Invalid archive row for {ticker} at {day}")
        result[day] = Decimal(amount)
    return result


def cash_support(raw, filing_spec, ticker_quotes, cash, first, last):
    filing = json.loads(raw[filing_spec["facts"]])
    if not str(filing["cik"]).isdigit() or int(filing["cik"]) != int(filing_spec["issuerId"]):
        raise ValueError("The issuer cash evidence belongs to a different company")
    # Company Facts serializes CIKs as either zero-padded text or integers.
    filing["cik"] = int(filing["cik"])
    supported = {day: filing_spec["facts"] for day in DIVIDENDS["issuer_periods"](
        json.dumps(filing).encode(), filing_spec["issuerId"], cash, min(ticker_quotes), max(ticker_quotes))}
    supported.update({day: value["file"] for day, value in DIVIDENDS["declaration_matches"](
        raw, filing_spec.get("declarations", {}), cash).items()})
    if any(day not in supported for day in cash if first < day <= last):
        raise ValueError(f"Uncorroborated issuer cash for {filing_spec['ticker']}")
    return supported


def match_price(secondary, official, ticker, day):
    if day not in secondary or abs(secondary[day] - official) > HALF_CENT:
        raise ValueError(f"Closing prices disagree for {ticker} at {day}")


def add_positions(plan, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = [freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt")]
    anchors = {row["securityId"]: row for row in map(json.loads, checked(PILOT / "decision-v2/decisions.jsonl",
                                                                      manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        original[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), policy["decisionQuote"]["revision"]))
    prices = SHARED["quote_rows"](original["closes"], "date")
    ex_prices = SHARED["quote_rows"](original["dividends"], "ex_date")
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    nport = checked(xml, evidence["terminalHoldingsSha256"])
    indexed = {row["securityId"]: row for row in evidence["rows"]}
    reviewed = {}
    price_columns = ["act_symbol", "date", "close", "volume"]
    cash_columns = ["act_symbol", "ex_date", "amount"]
    check_filing = DIVIDENDS["confirm_filing"]
    for ticker, spec in plan["positions"].items():
        parent_id = spec["securityId"]
        distribution, child = spec["distribution"], spec["distribution"]["child"]
        anchor, prior = anchors[parent_id], indexed[parent_id]
        if (anchor["ticker"], anchor["issuerId"], prior["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Unexpected frozen identity for {ticker}")
        if any(row["act_symbol"] == ticker for row in original["splits"]):
            raise ValueError(f"Unexpected recorded parent split for {ticker}")
        check_filing(raw, distribution["filing"])
        filed_date = date.fromisoformat(distribution["session"])
        check_filing(raw, {"file": distribution["filing"]["file"],
                           "pattern": rf"{filed_date:%B} {filed_date.day}, {filed_date.year}.{{0,200}}completed"})
        secondary, market_cash = COMMON["series"](raw[spec["series"]], spec)
        cash_dates = sorted(day for day in market_cash if decision < day <= portfolio_exit)
        archived_cash = {row["ex_date"]: Decimal(row["amount"]) for row in original["dividends"] if row["act_symbol"] == ticker}
        if spec.get("issuerHistory"):
            parent_cash = att_issuer_cash(raw[spec["issuerHistory"]], cash_dates, decision, portfolio_exit)
            cash_files = dict.fromkeys(parent_cash, spec["issuerHistory"])
        else:
            parent_cash = dict(archived_cash)
            parent_cash.update({day: Decimal(item["amount"]) for day, item in spec.get("declarations", {}).items()})
            nominal = {**{day: amount.quantize(Decimal("0.01")) for day, amount in market_cash.items()}, **parent_cash}
            cash_files = cash_support(raw, spec, secondary, nominal, decision, portfolio_exit)
        if sorted(parent_cash) != cash_dates or any(day not in parent_cash or abs(parent_cash[day] - amount) > Decimal("0.0005")
                                                    for day, amount in archived_cash.items()):
            raise ValueError(f"Corroborated parent cash inventory differs for {ticker}")
        for day, amount in parent_cash.items():
            vendor_amount = market_cash[day]
            if spec.get("vendorCashAlreadyNominal") and day < spec["vendorBasisBefore"]:
                vendor_amount /= Decimal(spec["vendorBasisFactor"])
            if abs(vendor_amount - amount) > Decimal("0.0005"):
                raise ValueError(f"Market and primary issuer cash differ for {ticker} at {day}")
        supplement = spec["repair"]
        if supplement["kind"] == "month-end":
            day = supplement["day"]
            rows = table(raw[supplement["file"]])
            if not re.search(rb"<th>Date</th>\s*<th>Adjusted price</th>\s*<th>Real price</th>", raw[supplement["file"]]):
                raise ValueError("Corroborating month-end source lacks the real price column")
            row, = [row for row in rows if len(row) == 3 and row[0] == date.fromisoformat(day).strftime("%B %Y")]
            if max(session for session in secondary if session.startswith(day[:7])) != day:
                raise ValueError("Corroborating monthly price and ex-date refer to different sessions")
            alternate = {day: Decimal(row[2].removeprefix("$"))}
        else:
            alternate = dolt(raw[supplement["file"]], price_columns, ticker)
        parent_terminal = {forecast_exit: prices[(ticker, forecast_exit)], portfolio_exit: prices[(ticker, portfolio_exit)]}
        opening = Decimal(str(anchor["decisionPrice"]))
        fill = prior["fromExecution"]["entry"]
        if prior["fromExecution"]["status"] != "filled" or fill["session"] != entry or Decimal(str(fill["close"])) != prices[(ticker, entry)]:
            raise ValueError(f"Frozen entry does not reconcile for {ticker}")
        for day, price in {decision: opening, entry: prices[(ticker, entry)], **parent_terminal}.items():
            match_price(secondary, price, ticker, day)
        if spec.get("parentTerminal13F"):
            mark = DIVIDENDS["REPLAY"]["terminal_13f"](raw, parent_id[7:-1], spec["parentTerminal13F"], forecast_exit)
        else:
            isin = parent_id.removeprefix("ISIN:")
            mark = SHARED["terminal_nport"](nport, forecast_exit, {isin})[isin]
        if abs(mark - parent_terminal[forecast_exit]) > Decimal("0.01"):
            raise ValueError(f"Filed parent class does not match the exit for {ticker}")

        def dividends(sid, cash, files, archive_close, fallback, quote_source, daily, symbol):
            actions = []
            for day, amount in sorted(cash.items()):
                close, origin = ((archive_close[day], quote_source) if day in archive_close
                                 else (fallback[day], plan["sources"][supplement["file"]]["source"]))
                match_price(daily, close, symbol, day)
                actions.append({"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                                "source": plan["sources"][files[day]]["source"], "reinvestAt": quoted(day, close, origin)})
            return actions

        actions = dividends(parent_id, parent_cash, cash_files, {day: ex_prices[(ticker, day)] for day in parent_cash
                            if (ticker, day) in ex_prices}, alternate, evidence["marketSource"], secondary, ticker)
        child_id, child_ticker = child["securityId"], child["ticker"]
        child_prices = dolt(raw[child["archiveCloses"]], price_columns, child_ticker)
        child_cash = dolt(raw[child["archiveCash"]], cash_columns, child_ticker)
        split_rows = json.loads(raw[child["archiveSplits"]])["data"]
        if split_rows["status"] != "success" or split_rows["rows"]:
            raise ValueError(f"Unexpected share actions for {child_ticker}")
        if child.get("series"):
            child_secondary, reported_cash = COMMON["series"](raw[child["series"]], child)
            child_market_cash = {day: amount for day, amount in reported_cash.items() if distribution["session"] < day <= portfolio_exit}
            if child_cash != child_market_cash:
                raise ValueError(f"Child cash inventories disagree for {child_ticker}")
            support = cash_support(raw, child, child_secondary, reported_cash, distribution["session"], portfolio_exit)
        else:
            check_filing(raw, child["noCashFiling"])
            if child_cash:
                raise ValueError(f"Unreconciled child cash for {child_ticker}")
            child_secondary = {row[0]: Decimal(row[4]) for row in table(raw[child["secondaryCloses"]]) if len(row) == 8
                               and row[0] in (forecast_exit, portfolio_exit) and int(row[6].replace(",", "")) > 0}
            support = {}
        for day in (forecast_exit, portfolio_exit):
            match_price(child_secondary, child_prices[day], child_ticker, day)
        mark = DIVIDENDS["REPLAY"]["terminal_13f"](raw, child["cusip"], child["terminal13F"], forecast_exit)
        if abs(mark - child_prices[forecast_exit]) > Decimal("0.01"):
            raise ValueError(f"Filed terminal class does not match the exit for {child_ticker}")
        actions.append({"type": "distribution", "securityId": parent_id, "session": distribution["session"],
                        "childId": child_id, "sharesPerParent": float(Decimal(distribution["sharesPerParent"])),
                        "source": plan["sources"][distribution["filing"]["file"]]["source"]})
        actions.extend(dividends(child_id, child_cash, support, child_prices, {},
                                 plan["sources"][child["archiveCloses"]]["source"], child_secondary, child_ticker))
        actions.sort(key=lambda action: action["session"])

        def path(start, end):
            return {"status": "filled", "entry": start, "actions": actions, "endQuotes": {
                parent_id: quoted(end, parent_terminal[end], evidence["marketSource"]),
                child_id: quoted(end, child_prices[end], plan["sources"][child["archiveCloses"]]["source"])}}

        prior.update({"reason": None, "terminalClassCorroborated": True,
                      "fromDecision": path(quoted(decision, opening, "Frozen decision ledger"), forecast_exit),
                      "fromExecution": path(fill, portfolio_exit)})
        reviewed[ticker] = {"securityId": parent_id, "childSecurityId": child_id, "shareDistribution": distribution["sharesPerParent"],
                            "parentCashSessions": len(parent_cash), "childCashSessions": len(child_cash)}
    return reviewed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "child-cash-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "share-action-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier receipt")
    raw, sources = SHARED["original_bytes"](args.sources, plan["sources"])
    evidence = read_archive(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    positions = add_positions(plan, raw, args.market, evidence, manifest, freeze, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["childCashSupplement"] = provenance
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
    new_ids = {position["securityId"] for position in positions.values()}
    if (indexed.keys() != previous_rows.keys() or
            {sid for sid in indexed if indexed[sid] != previous_rows[sid]} != new_ids):
        raise ValueError("The new outcome evidence changed other frozen holdings")
    for position in positions.values():
        row = indexed[position["securityId"]]
        if row["fromDecision"]["status"] != "observed" or row["fromExecution"]["status"] != "observed":
            raise ValueError("The distribution evidence did not produce shareholder wealth")
        position["decisionWealthNet"] = row["fromDecision"]["net"]
        position["executionWealthNet"] = row["fromExecution"]["net"]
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
               "sourceCodeSha256": {file.name: checksum(file.read_bytes())
                for file in (Path(__file__), SHARE_ACTIONS, COMMON["REINVESTMENT"], COMMON["COMMON"]["DIVIDENDS"],
                             DIVIDENDS["CONTINUING"], SHARED["VISIBLE"], SHARED["ROWS"], DIVIDENDS["REPLAY"]["HELPERS"],
                             Path("scripts/valuation-research-outcomes.ts"), Path("scripts/valuation-research-wealth.ts"))},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
