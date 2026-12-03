"""Resolve documented cash precision and filed closing-price disagreements."""

import argparse
from collections import defaultdict
from datetime import date
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess

REPLACEMENTS = Path(__file__).with_name("valuation-research-pilot-replacements.py")
REPLAY = runpy.run_path(REPLACEMENTS)
PILOT, SHARED, DIVIDENDS, TRACK = (REPLAY[key] for key in ("PILOT", "SHARED", "DIVIDENDS", "TRACK"))
checked, checksum, archive, read_archive, match_price, quoted = (
    REPLAY[key] for key in ("checked", "checksum", "archive", "read_archive", "match_price", "quoted"))
ROUNDING = Decimal("0.0005")


def published_dividends(raw, include_prices):
    if include_prices and b"<th>Close Price</th>" not in raw:
        raise ValueError("Expected a published nominal dividend and close table")
    by_date, prices, payments = defaultdict(list), {}, {}
    for row in TRACK["REPLAY"]["table"](raw):
        if len(row) != 5 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", row[0]):
            continue
        session, paid, amount, _, close = row
        amount = Decimal(amount.split()[0])
        if paid < session or amount <= 0 or (amount, paid) in by_date[session]:
            raise ValueError(f"Unexpected published dividend for {session}")
        by_date[session].append((amount, paid))
        payments[session] = sum(v[0] for v in by_date[session])
        if include_prices and close.endswith(" USD"):
            value = Decimal(close.removesuffix(" USD"))
            if session in prices and prices[session] != value:
                raise ValueError(f"Ambiguous ex-date close on {session}")
            prices[session] = value
    return prices, payments


def proved_cash(ticker, spec, raw, cash, quotes, first, last):
    visible = runpy.run_path(SHARED["VISIBLE"])["visible_blocks"]
    def confirm(name, pattern):
        body = raw[name]
        if name.endswith(".pdf"):
            text = " ".join(subprocess.check_output(
                ["pdftotext", "-layout", "-", "-"], input=body, stderr=subprocess.PIPE).decode().split())
        else:
            text = " ".join(visible(body))
        if not re.search(pattern, text, re.IGNORECASE):
            raise ValueError(f"Issuer text did not confirm {ticker} in {name}")

    for item in spec.get("filings", []):
        confirm(item["file"], item["pattern"])
    facts = json.loads(raw[spec["facts"]])
    if int(facts["cik"]) != int(spec["issuerId"]):
        raise ValueError(f"SEC facts have the wrong issuer for {ticker}")
    facts["cik"] = int(facts["cik"])
    periods = DIVIDENDS["issuer_periods"](json.dumps(facts).encode(), facts["cik"], cash, min(quotes), max(quotes))
    support = dict.fromkeys(periods, spec["facts"])
    for day, item in spec.get("declaredPayments", {}).items():
        if not 0 <= (date.fromisoformat(item["record"]) - date.fromisoformat(day)).days <= 4 or Decimal(item["amount"]) != cash[day]:
            raise ValueError(f"Declaration on {day} does not align with the cash series for {ticker}")
        for pattern in item["patterns"]:
            confirm(item["file"], pattern)
        support[day] = item["file"]
    for rate in spec.get("quarterlyRates", []):
        confirm(rate["file"], rate["pattern"])
        selected = {day: amount for day, amount in cash.items() if rate["first"] <= day <= rate["last"]}
        if len(selected) != rate["count"] or set(selected.values()) != {Decimal(rate["rate"])}:
            raise ValueError(f"The filed quarterly rate differs for {ticker} since {rate['first']}")
        support.update(dict.fromkeys(selected, rate["file"]))
    if any(day not in support for day in cash if first < day <= last):
        raise ValueError(f"Incomplete issuer corroboration for {ticker}")
    return support


def resolve(plan, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = (freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    rows = {row["securityId"]: row for row in evidence["rows"]}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        original[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), policy["decisionQuote"]["revision"]))
    entries = SHARED["quote_rows"](original["closes"], "date")
    ex_prices = SHARED["quote_rows"](original["dividends"], "ex_date")
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    nport = checked(xml, evidence["terminalHoldingsSha256"])
    sources = plan["sources"]
    resolved = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        anchor, prior = anchors[sid], rows[sid]
        if (anchor["ticker"], anchor["issuerId"], prior["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Unexpected frozen holding for {ticker}")
        if any(row["act_symbol"] == ticker for row in original["splits"]):
            raise ValueError(f"Unexpected recorded split for {ticker}")
        fill = prior["fromExecution"]["entry"]
        if prior["fromExecution"]["status"] != "filled" or fill["session"] != entry or Decimal(str(fill["close"])) != entries[(ticker, entry)]:
            raise ValueError(f"Frozen fill differs for {ticker}")
        opening = Decimal(str(anchor["decisionPrice"]))
        archived = {r["ex_date"]: Decimal(r["amount"]) for r in original["dividends"] if r["act_symbol"] == ticker}
        if spec.get("preciseTable"):
            table_prices, nominal = published_dividends(raw[spec["preciseTable"]], "retiredMarket" in spec)
        if spec.get("retiredMarket"):
            quotes = {**table_prices, decision: opening, entry: entries[(ticker, entry)], portfolio_exit: entries[(ticker, portfolio_exit)]}
            price_file = spec["retiredMarket"]
            market_prices = REPLAY["archived_closes"](raw[price_file])
            for day in (forecast_exit, portfolio_exit):
                match_price(market_prices, entries[(ticker, day)], ticker, day)
        else:
            quotes, vendor = REPLAY["COMMON"]["COMMON"]["series"](raw[spec["series"]], {**spec, "ticker": ticker})
            price_file = spec["nasdaqCloses"]
            market_prices = TRACK["nasdaq_closes"](raw[price_file], ticker)
            if spec.get("preciseTable"):
                v = {day: amt for day, amt in vendor.items() if decision < day <= portfolio_exit}
                correct = {day: amt for day, amt in nominal.items() if decision < day <= portfolio_exit}
                if v.keys() != correct.keys() or any(abs(v[day] - amt) > ROUNDING for day, amt in correct.items()):
                    raise ValueError(f"Rounded market dividend series differs for {ticker}")
            else:
                nominal = vendor
            for day, px in {decision: opening, entry: entries[(ticker, entry)],
                            forecast_exit: market_prices[forecast_exit], portfolio_exit: market_prices[portfolio_exit]}.items():
                match_price(quotes, px, ticker, day)

        filed_marks = {}
        alternate = spec.get("terminalReports", [])
        if alternate:
            for name in alternate:
                filed_marks[name] = SHARED["terminal_nport"](raw[name], forecast_exit, {sid[5:]})[sid[5:]]
            if len(filed_marks) != len(alternate):
                raise ValueError(f"Duplicate terminal filings for {ticker}")
            match_price(REPLAY["archived_closes"](raw[spec["terminalMarketCheck"]]), market_prices[forecast_exit], ticker, forecast_exit)
            match_price(REPLAY["archived_closes"](raw[spec["terminalMarketCheck"]]), market_prices[portfolio_exit], ticker, portfolio_exit)
        elif spec.get("terminal13F"):
            filed_marks["State Street Form 13F"] = DIVIDENDS["REPLAY"]["terminal_13f"](raw, sid[7:-1], spec["terminal13F"], forecast_exit)
        else:
            filed_marks["SPY Form N-PORT"] = SHARED["terminal_nport"](nport, forecast_exit, {sid[5:]})[sid[5:]]
        if any(abs(px - market_prices[forecast_exit]) > Decimal("0.01") for px in filed_marks.values()):
            raise ValueError(f"Filed terminal marks differ for {ticker}")
        terminal_conflict = {}
        if item := spec.get("conflictingTerminal13F"):
            value = DIVIDENDS["REPLAY"]["terminal_13f"](raw, sid[7:-1], item, forecast_exit)
            if abs(value - market_prices[forecast_exit]) <= Decimal("0.01"):
                raise ValueError(f"The documented filing discrepancy disappeared for {ticker}")
            terminal_conflict = {"stateStreetMarkUsd": str(value.quantize(Decimal("0.0001"))),
                                 "issuerProxyMarkUsd": spec["conflictingIssuerMarkUsd"]}

        cash = {day: amt for day, amt in nominal.items() if decision < day <= portfolio_exit}
        missing = set(spec.get("missingExDates", []))
        if archived.keys() | missing != cash.keys() or archived.keys() & missing:
            raise ValueError(f"Frozen dividend calendar differs for {ticker}")
        if any(abs(cash[day] - amt) > ROUNDING for day, amt in archived.items()):
            raise ValueError(f"Frozen nominal dividend precision differs for {ticker}")
        support = proved_cash(ticker, spec, raw, nominal, quotes, decision, portfolio_exit)
        actions = []
        for day, amount in sorted(cash.items()):
            if (ticker, day) in ex_prices:
                close, origin = ex_prices[(ticker, day)], evidence["marketSource"]
                if day in market_prices:
                    match_price(market_prices, close, ticker, day)
            else:
                close, origin = market_prices[day], sources[price_file]["source"]
            match_price(quotes, close, ticker, day)
            actions.append({"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                            "source": sources[support[day]]["source"], "reinvestAt": quoted(day, close, origin)})

        def path(start, end):
            return {"status": "filled", "entry": start, "actions": actions, "endQuotes": {
                sid: quoted(end, market_prices[end], sources[price_file]["source"])}}

        prior.update({"reason": None, "terminalClassCorroborated": True,
                      "fromDecision": path(quoted(decision, opening, "Frozen decision ledger"), forecast_exit),
                      "fromExecution": path(fill, portfolio_exit)})
        resolved[ticker] = {"securityId": sid, "cashSessions": len(cash), "missingExDates": sorted(missing),
                            "filedTerminalMarksUsd": {name: str(px.quantize(Decimal("0.01"))) for name, px in filed_marks.items()}}
        if terminal_conflict:
            resolved[ticker]["conflictingFiledMarksUsd"] = terminal_conflict
    return resolved


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "cash-disputes-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "replacement-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier evidence")
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    evidence = read_archive(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    positions = resolve(plan, raw, args.market, evidence, manifest, freeze, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["cashDisputesSupplement"] = provenance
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
        raise ValueError("The supplement changed other frozen holdings")
    for position in positions.values():
        row = indexed[position["securityId"]]
        for scope, key in (("fromDecision", "decisionWealth"), ("fromExecution", "executionWealth")):
            if row[scope]["status"] != "observed":
                raise ValueError("The resolved evidence did not produce shareholder wealth")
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
