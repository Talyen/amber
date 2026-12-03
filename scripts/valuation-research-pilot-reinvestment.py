"""Recover cash-reinvestment quotes without changing the frozen pilot orders."""

import argparse
from collections import defaultdict
from decimal import Decimal
import gzip
import json
from pathlib import Path
import runpy
import subprocess

DIVIDENDS = Path(__file__).with_name("valuation-research-pilot-dividends.py")
COMMON = runpy.run_path(DIVIDENDS)
PILOT, STORE, SHARED = (COMMON[name] for name in ("PILOT", "STORE", "SHARED"))
checked, checksum, archive, quoted = (COMMON[name] for name in ("checked", "checksum", "archive", "quoted"))


def archived_rows(raw, ticker, windows):
    data = json.loads(raw)["data"]
    allowed = {day for days in windows.values() for day in days}
    if data["status"] != "success" or [col["name"] for col in data["columns"]] != ["act_symbol", "date", "close", "volume"]:
        raise ValueError("Unexpected DoltHub price response")
    rows = {}
    for symbol, day, close, volume in data["rows"]:
        if symbol != ticker or day not in allowed or day in rows:
            raise ValueError(f"Unregistered or duplicate OHLCV record for {ticker}: {day}")
        rows[day] = (Decimal(close), int(volume)) if close is not None and volume else None
    return rows


def corroborate(day, window, quotes, archive_rows):
    sessions = sorted(quotes)
    index = sessions.index(day)
    if sessions[index - 3:index + 4] != window or len(window) != 7:
        raise ValueError(f"Unregistered surrounding sessions for {day}")
    result = archive_rows.get(day)
    tolerance = Decimal("0.005")
    if result:
        close, volume = result
        if close <= 0 or volume <= 0 or abs(close - quotes[day]) > tolerance:
            raise ValueError(f"Sources disagree on the reinvestment close for {day}")
        return close, {"basis": "both-sources-on-session"}
    controls = [control for control in window if control != day]
    if any(not archive_rows.get(control) or archive_rows[control][1] <= 0 or
           abs(archive_rows[control][0] - quotes[control]) > tolerance for control in controls):
        raise ValueError(f"The secondary share basis is uncorroborated at {day}")
    return quotes[day], {"basis": "secondary-close-with-surrounding-controls", "matchedControlSessions": controls}


def read_archive(reference):
    raw = gzip.decompress(checked(STORE / reference["objectSha256"], reference["objectSha256"]))
    if checksum(raw) != reference["rawSha256"]:
        raise ValueError("Archived evidence bytes changed")
    return json.loads(raw)


def reconcile(plan, raw, market, evidence, manifest, freeze, policy):
    decision, entry, forecast_exit, portfolio_exit = [freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt")]
    decisions = {row["securityId"]: row for row in map(json.loads, checked(PILOT / "decision-v2/decisions.jsonl",
                                                                         manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    market_data = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        market_data[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(market / name, digest), policy["decisionQuote"]["revision"]))
    archive_prices = SHARED["quote_rows"](market_data["closes"], "date")
    dividend_prices = SHARED["quote_rows"](market_data["dividends"], "ex_date")
    archive_cash = {(item["act_symbol"], item["ex_date"]): Decimal(item["amount"]) for item in market_data["dividends"]}
    if len(archive_cash) != len(market_data["dividends"]):
        raise ValueError("Duplicate cash rows in the original archive")
    splits = {item["act_symbol"] for item in market_data["splits"] if decision <= item["ex_date"] <= portfolio_exit}
    xml, = market.glob(f"{forecast_exit}-spy-*.xml")
    holdings = checked(xml, evidence["terminalHoldingsSha256"])
    rows = {row["securityId"]: row for row in evidence["rows"]}
    audit = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        old, anchor = rows[sid], decisions[sid]
        if (anchor["ticker"], anchor["issuerId"], old["ticker"], old["reason"]) != (
                ticker, spec["issuerId"], ticker, "corporate-action-chain-unreviewed") or ticker in splits:
            raise ValueError(f"Unexpected frozen identity or split for {ticker}")
        for filing in spec.get("shareActionFilings", []):
            COMMON["confirm_filing"](raw, filing)
        market_closes, payments = COMMON["series"](raw[spec["series"]], ticker, spec["exchange"])
        original = {day: amount for (symbol, day), amount in archive_cash.items() if symbol == ticker}
        excluded = spec.get("excludedVendorCash")
        if excluded:
            for source in excluded["filings"]:
                COMMON["confirm_filing"](raw, source)
            for day, amount in excluded["amounts"].items():
                if original.get(day) != Decimal(amount) or payments.get(day) != Decimal(amount):
                    raise ValueError(f"The vendor cash conflict changed at {ticker} {day}")
                del original[day], payments[day]
        changes = {day: amount for day, amount in payments.items() if decision < day <= portfolio_exit}
        declarations = COMMON["declaration_matches"](raw, spec.get("declarations", {}), changes)
        if (not changes or any(changes.get(day) != amount for day, amount in original.items()) or
                changes.keys() - original.keys() - declarations.keys()):
            raise ValueError(f"Cash dates or amounts could not be reconciled for {ticker}")
        support = COMMON["issuer_periods"](raw[spec["facts"]], spec["issuerId"], payments, min(market_closes), max(market_closes))
        support.update(declarations)
        if changes.keys() - support.keys():
            raise ValueError(f"Issuer filings cannot reconcile cash for {ticker}")
        windows = spec.get("quoteWindows", {})
        extra = archived_rows(raw[spec["quoteArchive"]], ticker, windows) if windows else {}
        ref = {decision: Decimal(str(anchor["decisionPrice"])),
               **{day: archive_prices[(ticker, day)] for day in (entry, forecast_exit, portfolio_exit)}}
        fill = old["fromExecution"]["entry"]
        if (any(market_closes.get(day) != close for day, close in ref.items()) or
                fill["session"] != entry or Decimal(str(fill["close"])) != ref[entry]):
            raise ValueError(f"Decision, execution or exit prices changed for {ticker}")
        isin = sid.removeprefix("ISIN:")
        mark = SHARED["terminal_nport"](holdings, forecast_exit, {isin})[isin]
        if abs(mark - ref[forecast_exit]) > Decimal("0.01"):
            raise ValueError(f"The filed class and terminal mark do not corroborate {ticker}")
        actions, supplemental = [], {}
        for day, amount in sorted(changes.items()):
            known = dividend_prices.get((ticker, day), archive_prices.get((ticker, day)))
            quote_source = evidence["marketSource"]
            if known is None:
                known, proof = corroborate(day, windows[day], market_closes, extra)
                if proof["basis"] == "secondary-close-with-surrounding-controls":
                    quote_source = plan["sources"][spec["series"]]["source"]
                supplemental[day] = {**proof, "close": str(known), "source": quote_source}
            elif abs(market_closes[day] - known) > Decimal("0.005"):
                raise ValueError(f"Original reinvestment prices disagree at {ticker} {day}")
            source = plan["sources"][support[day].get("file", spec["facts"])]["source"]
            actions.append({"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                            "source": source, "reinvestAt": quoted(day, known, quote_source)})
        if supplemental.keys() != windows.keys():
            raise ValueError(f"Unexpected reinvestment gaps for {ticker}")

        def path(start, exit_day):
            return {"status": "filled", "entry": start, "actions": actions,
                    "endQuotes": {sid: quoted(exit_day, ref[exit_day], evidence["marketSource"])}}

        old.update({"reason": None, "terminalClassCorroborated": True,
                    "fromDecision": path(quoted(decision, ref[decision], "Frozen decision ledger"), forecast_exit),
                    "fromExecution": path(fill, portfolio_exit)})
        audit[ticker] = {"securityId": sid, "cashSessions": len(actions), "supplementalQuotes": supplemental}
        if excluded:
            audit[ticker]["excludedVendorCash"] = excluded["amounts"]
    return audit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "reinvestment-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    raw, sources = SHARED["original_bytes"](args.sources, plan["sources"])
    prior = json.loads(checked(PILOT / "dividend-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier dividend receipt")
    evidence = read_archive(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    positions = reconcile(plan, raw, args.market, evidence, manifest, freeze, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["reinvestmentSupplement"] = provenance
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
    previous = read_archive(prior["archives"]["score"])["strategies"]
    rows = {row["securityId"]: row for row in report["rows"]}
    conditional = set()
    for position in positions.values():
        sid = position["securityId"]
        if rows[sid]["fromExecution"]["status"] != "observed":
            raise ValueError(f"Reconciliation did not produce wealth for {sid}")
        position["executionWealthNet"] = rows[sid]["fromExecution"]["net"]
        if any(quote["basis"] == "secondary-close-with-surrounding-controls" for quote in position["supplementalQuotes"].values()):
            conditional.add(sid)
    ranked, strategies = set(), {}
    for name, strategy in report["strategies"].items():
        if strategy["intended"] != previous[name]["intended"]:
            raise ValueError(f"Frozen intended weights changed for {name}")
        if name == "eligible-equal-weight":
            continue
        ranked.update(order["securityId"] for order in strategy["intended"])
        strategies[name] = {key: strategy[key] for key in ("observedWeight", "unresolvedWeight", "documentedNetGrowthBounds")}
        conditional_weight = sum(order["weight"] for order in strategy["intended"] if order["securityId"] in conditional)
        strategies[name]["surroundingSessionWeightFromThisSupplement"] = conditional_weight
        strategies[name]["observedWeightExcludingSurroundingSessionPathsFromThisSupplement"] = strategy["observedWeight"] - conditional_weight
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "unresolvedRankedSecurities": sum(rows[sid]["fromExecution"]["status"] == "unresolved" for sid in ranked),
               "positions": positions, "pathsUsingSurroundingSessionControls": len(conditional), "strategies": strategies,
               "sourceObjects": sources, "sourceCodeSha256": {file.name: checksum(file.read_bytes()) for file in (
                   Path(__file__), DIVIDENDS, COMMON["CONTINUING"], SHARED["VISIBLE"], COMMON["REPLAY"]["HELPERS"],
                   Path("scripts/valuation-research-outcomes.ts"), Path("scripts/valuation-research-wealth.ts"))},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
