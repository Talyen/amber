"""Reconcile frozen no-dividend, stock-split and spin-off pilot positions."""

import argparse
from collections import defaultdict
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess

REINVESTMENT = Path(__file__).with_name("valuation-research-pilot-reinvestment.py")
COMMON = runpy.run_path(REINVESTMENT)
DIVIDENDS = COMMON["COMMON"]
PILOT, SHARED = COMMON["PILOT"], COMMON["SHARED"]
checked, checksum, archive, quoted = (COMMON[name] for name in ("checked", "checksum", "archive", "quoted"))


def series(raw, spec):
    ticker, currency, exchange = spec["ticker"], "USD", spec["exchange"]
    chart = json.loads(raw, parse_float=Decimal)["chart"]
    result, = chart["result"]
    meta = result["meta"]
    expected = (ticker, currency, exchange, "1d", "America/New_York")
    if (meta["symbol"], meta["currency"], meta["exchangeName"], meta["dataGranularity"],
            meta["exchangeTimezoneName"]) != expected or chart["error"] is not None:
        raise ValueError(f"Unexpected closing series for {ticker}")
    actions = result.get("events", {})
    splits = {DIVIDENDS["study_date"](row["date"]): row["splitRatio"] for row in actions.get("splits", {}).values()}
    if (set(actions) - {"dividends", "splits"} or splits != spec.get("vendorSplitFlags", {}) or
            len(splits) != len(actions.get("splits", {}))):
        raise ValueError(f"Unexpected vendor share events for {ticker}")
    factor, expires = Decimal(spec.get("vendorBasisFactor", "1")), spec.get("vendorBasisBefore", "9999-12-31")
    quote, = result["indicators"]["quote"]
    sessions = [DIVIDENDS["study_date"](timestamp) for timestamp in result["timestamp"]]
    if len(sessions) != len(set(sessions)) or not len(sessions) == len(quote["close"]) == len(quote["volume"]):
        raise ValueError(f"Unaligned market observations for {ticker}")
    prices = {day: (Decimal(close) * (factor if day < expires else 1)).quantize(Decimal("0.01"))
              for day, close, volume in zip(sessions, quote["close"], quote["volume"]) if close and close > 0 and volume and volume > 0}
    cash = {DIVIDENDS["study_date"](row["date"]): Decimal(row["amount"]) for row in actions.get("dividends", {}).values()}
    if len(cash) != len(actions.get("dividends", {})) or any(amount <= 0 for amount in cash.values()):
        raise ValueError(f"Invalid dividends for {ticker}")
    return prices, {day: amount * (factor if day < expires else 1) for day, amount in cash.items()}


def check_cash(raw, spec, prices, corrected, first, last):
    for source in spec.get("declarations", {}).values():
        DIVIDENDS["confirm_filing"](raw, source)
    periods = DIVIDENDS["issuer_periods"](raw[spec["facts"]], spec["issuerId"], corrected, min(prices), max(prices)) if spec.get("facts") else {}
    covered = {}
    for year, statement in spec.get("calendarYearTotals", {}).items():
        DIVIDENDS["confirm_filing"](raw, statement)
        selected = {day: amount for day, amount in corrected.items() if day.startswith(year)}
        if sum(selected.values()) != Decimal(statement["amount"]):
            raise ValueError(f"Dividends do not agree with the issuer's {year} original share basis")
        covered.update({day: statement["file"] for day in selected})
    for day, amount in corrected.items():
        if not first < day <= last or day in covered:
            continue
        declaration = spec.get("declarations", {}).get(day)
        if declaration and amount == Decimal(declaration["amount"]):
            covered[day] = declaration["file"]
        elif day in periods:
            covered[day] = spec["facts"]
        else:
            raise ValueError(f"No filed cash evidence for {spec['ticker']} on {day}")
    return covered


def reconstruct(plan, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = [freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt")]
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    published = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        published[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), policy["decisionQuote"]["revision"]))
    prices = SHARED["quote_rows"](published["closes"], "date")
    dividend_prices = SHARED["quote_rows"](published["dividends"], "ex_date")
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    nport = checked(xml, evidence["terminalHoldingsSha256"])
    rows = {row["securityId"]: row for row in evidence["rows"]}
    trace = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        old, anchor = rows[sid], anchors[sid]
        if (anchor["ticker"], anchor["issuerId"], old["ticker"], old["reason"]) != (
                ticker, spec["issuerId"], ticker, "corporate-action-chain-unreviewed"):
            raise ValueError(f"Unexpected frozen identity for {ticker}")
        for filing in spec["filings"]:
            DIVIDENDS["confirm_filing"](raw, filing)
        secondary, vendor_cash = series(raw[spec["series"]], spec)
        reference = {decision: Decimal(str(anchor["decisionPrice"])),
                     **{day: prices[(ticker, day)] for day in (entry, forecast_exit, portfolio_exit)}}
        fill = old["fromExecution"]["entry"]
        if (any(secondary.get(day) != price for day, price in reference.items()) or fill["session"] != entry or
                Decimal(str(fill["close"])) != reference[entry]):
            raise ValueError(f"Frozen entry or terminal close does not reconcile for {ticker}")
        isin = sid.removeprefix("ISIN:")
        marks = SHARED["terminal_nport"](nport, forecast_exit, {isin})
        if abs(reference[forecast_exit] - marks[isin]) > Decimal("0.01"):
            raise ValueError(f"Fund filing does not corroborate the terminal class for {ticker}")
        declared = {row["ex_date"]: Decimal(row["amount"]) for row in published["dividends"] if row["act_symbol"] == ticker}
        actions, child_terminal = [], {}
        observed_cash = {day: cash for day, cash in vendor_cash.items() if decision < day <= portfolio_exit}
        if declared.keys() != observed_cash.keys() or any(abs(declared[day] - amount) > Decimal("0.000002")
                                                           for day, amount in observed_cash.items()):
            raise ValueError(f"The original and secondary cash histories differ for {ticker}")
        normalized = {**{day: amount.quantize(Decimal("0.01")) for day, amount in vendor_cash.items()}, **declared}
        supported = check_cash(raw, spec, secondary, normalized, decision, portfolio_exit)
        for day, amount in sorted(declared.items()):
            close = dividend_prices[(ticker, day)]
            if abs(close - secondary[day]) > Decimal("0.005"):
                raise ValueError(f"The nominal reinvestment price differs for {ticker} {day}")
            actions.append({"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                            "source": plan["sources"][supported[day]]["source"],
                            "reinvestAt": quoted(day, close, evidence["marketSource"])})
        splits = {row["ex_date"]: Decimal(row["to_factor"]) / Decimal(row["for_factor"])
                  for row in published["splits"] if row["act_symbol"] == ticker}
        if splits != {day: Decimal(ratio) for day, ratio in spec.get("archiveSplitFlags", {}).items()}:
            raise ValueError(f"The original archive split inventory differs for {ticker}")
        split = spec.get("split")
        if split:
            actions.append({"type": "split", "securityId": sid, "session": split["session"], "newPerOld": float(Decimal(split["ratio"])),
                            "source": plan["sources"][split["filing"]]["source"]})
        distribution = spec.get("distribution")
        if distribution:
            child = distribution["child"]
            child_id, child_ticker = child["securityId"], child["ticker"]
            for filing in child["filings"]:
                DIVIDENDS["confirm_filing"](raw, filing)
            child_prices, child_cash = series(raw[child["series"]], child)
            if any(distribution["session"] <= day <= portfolio_exit for day in child_cash):
                raise ValueError(f"The child security has unreconciled cash events: {child_ticker}")
            for cash_file in child["noCashSources"]:
                if json.loads(raw[cash_file])["data"]["rows"]:
                    raise ValueError(f"The primary archive has child cash events: {child_ticker}")
            data = json.loads(raw[child["closes"]])["data"]
            if data["status"] != "success" or [col["name"] for col in data["columns"]] != ["act_symbol", "date", "close", "volume"]:
                raise ValueError(f"Malformed child quote evidence: {child_ticker}")
            for symbol, day, close, volume in data["rows"]:
                if symbol != child_ticker or day in child_terminal or int(volume) <= 0 or Decimal(close) != child_prices.get(day):
                    raise ValueError(f"Unreconciled child close: {symbol} {day}")
                child_terminal[day] = Decimal(close)
            if child_terminal.keys() != {forecast_exit, portfolio_exit}:
                raise ValueError(f"Missing child exits: {child_ticker}")
            mark = DIVIDENDS["REPLAY"]["terminal_13f"](raw, child["cusip"], child["terminal13F"], forecast_exit)
            if abs(mark - child_terminal[forecast_exit]) > Decimal("0.01"):
                raise ValueError(f"The fund filing does not corroborate {child_ticker}")
            actions.append({"type": "distribution", "securityId": sid, "session": distribution["session"], "childId": child_id,
                            "sharesPerParent": distribution["numerator"] / distribution["denominator"],
                            "source": plan["sources"][distribution["filing"]]["source"]})
        actions.sort(key=lambda action: action["session"])

        def path(start, end):
            terminal = {sid: quoted(end, reference[end], evidence["marketSource"])}
            if distribution:
                terminal[child_id] = quoted(end, child_terminal[end], plan["sources"][child["closes"]]["source"])
            return {"status": "filled", "entry": start, "actions": actions, "endQuotes": terminal}

        old.update({"reason": None, "terminalClassCorroborated": True,
                    "fromDecision": path(quoted(decision, reference[decision], "Frozen decision ledger"), forecast_exit),
                    "fromExecution": path(fill, portfolio_exit)})
        trace[ticker] = {"securityId": sid, "cashSessions": len(declared), "stockSplit": split, "stockDistribution": distribution}
    return trace


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "share-action-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    raw, sources = SHARED["original_bytes"](args.sources, plan["sources"])
    prior = json.loads(checked(PILOT / "reinvestment-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier receipt")
    evidence = COMMON["read_archive"](plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    positions = reconstruct(plan, raw, args.market, evidence, manifest, freeze, policy)
    aliases = plan["unresolvedAliases"]
    for position in aliases.values():
        for filing in position["filings"]:
            DIVIDENDS["confirm_filing"](raw, filing)
        terminal_mark = DIVIDENDS["REPLAY"]["terminal_13f"](
            raw, position["terminalCusip"], position["terminal13F"], freeze["forecastExitAt"][:10])
        position["filedTerminalMarkUsd"] = str(terminal_mark.quantize(Decimal("0.01")))
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["shareActionSupplement"] = provenance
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
    indexed = {row["securityId"]: row for row in report["rows"]}
    previous = COMMON["read_archive"](prior["archives"]["score"])["strategies"]
    for position in positions.values():
        row = indexed[position["securityId"]]
        if row["fromDecision"]["status"] != "observed" or row["fromExecution"]["status"] != "observed":
            raise ValueError("The new action evidence did not produce shareholder wealth")
        position["executionWealthNet"] = row["fromExecution"]["net"]
    for position in aliases.values():
        if indexed[position["securityId"]]["fromExecution"]["status"] != "unresolved":
            raise ValueError("An unfinished ticker change was treated as observed")
    ranked, strategies = set(), {}
    for name, strategy in report["strategies"].items():
        if strategy["intended"] != previous[name]["intended"]:
            raise ValueError(f"Frozen weights changed for {name}")
        if name == "eligible-equal-weight":
            continue
        ranked.update(order["securityId"] for order in strategy["intended"])
        strategies[name] = {key: strategy[key] for key in ("observedWeight", "unresolvedWeight", "documentedNetGrowthBounds")}
        strategies[name]["newlyObservedWeight"] = strategy["observedWeight"] - previous[name]["observedWeight"]
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "positions": positions, "unresolvedAliases": aliases,
               "unresolvedRankedSecurities": sum(indexed[sid]["fromExecution"]["status"] == "unresolved" for sid in ranked),
               "strategies": strategies, "sourceObjects": sources, "sourceCodeSha256": {file.name: checksum(file.read_bytes())
                for file in (Path(__file__), REINVESTMENT, COMMON["DIVIDENDS"], DIVIDENDS["CONTINUING"], SHARED["VISIBLE"],
                             DIVIDENDS["REPLAY"]["HELPERS"], Path("scripts/valuation-research-outcomes.ts"),
                             Path("scripts/valuation-research-wealth.ts"))},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
