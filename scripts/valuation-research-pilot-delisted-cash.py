"""Bound delisted common shares with filed cash entitlements and disputed reinvestment closes."""

import argparse
from collections import defaultdict
from decimal import Decimal
import json
from math import inf, nextafter, prod
from pathlib import Path
import runpy
import subprocess

PUBLISHED = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-published-dividends.py"))
ORDINARY, EVENTS, PILOT, SHARED, checked, checksum, archive, read_archive, quoted = (
    PUBLISHED[k] for k in ("ORDINARY", "EVENTS", "PILOT", "SHARED", "checked", "checksum", "archive", "read_archive", "quoted")
)
historical_closes = PUBLISHED["TERMINAL"]["CASH"]["RANKED"]["PRIOR"]["REPLAY"]["archived_closes"]


def legacy_dividends(ticker, spec, raw, sources, original, market_source, first, exit_day):
    source = spec["marketPayouts"]
    payouts, secondary, _ = ORDINARY["REGULAR"]["source_tables"]({f"{ticker.lower()}-batch-digrin.htm": raw[source]}, ticker, {})
    period = {day: amount for day, (amount, _) in payouts.items() if first < day < exit_day}
    stored = [row for row in original["dividends"] if row["act_symbol"] == ticker]
    if (len(stored) != len(period) or period != {row["ex_date"]: Decimal(row["amount"]) for row in stored}
            or any(day >= exit_day and day <= spec["portfolioHorizon"] for day in payouts)):
        raise ValueError(f"Original archived and legacy payment inventories disagree for {ticker}")
    for proof in spec.get("noCashFilings", []):
        ORDINARY["verify_terms"](raw, proof)
    approved = spec.get("payoutFilings", {})
    if period.keys() != approved.keys() or (not period and not spec.get("noCashFilings")):
        raise ValueError(f"The full dividend inventory for {ticker} requires original filing support")
    disputed = spec.get("disputedClose")
    independent = historical_closes(raw[disputed["priceFile"]]) if disputed else {}
    old_closes = SHARED["quote_rows"](stored, "ex_date")
    missing = set(period) - {day for _, day in old_closes}
    if missing != ({disputed["day"]} if disputed else set()):
        raise ValueError(f"Original ex-dividend close inventory changed for {ticker}")
    actions, lower_price, upper_price = [], {}, {}
    for day, amount in sorted(period.items()):
        proof = approved[day]
        ORDINARY["verify_terms"](raw, proof)
        if payouts[day][1] != proof["paid"] or amount != Decimal(proof["amount"]):
            raise ValueError(f"Filed dividend consideration differs for {ticker} on {day}")
        if day in missing:
            if (independent[day] != Decimal(disputed["independent"]) or secondary[day] != Decimal(disputed["vendor"])
                    or abs(independent[day] - secondary[day]) != Decimal(".01")):
                raise ValueError(f"The documented nominal close discrepancy changed for {ticker}")
            lower_price[day], upper_price[day] = sorted((independent[day], secondary[day]))
            reinvestment = None
        else:
            close = old_closes[(ticker, day)]
            if secondary[day] != close:
                raise ValueError(f"The original dividend-close check disagrees for {ticker} on {day}")
            lower_price[day] = upper_price[day] = close
            reinvestment = quoted(day, close, market_source)
        actions.append({"type": "dividend", "session": day, "securityId": spec["securityId"], "amount": float(amount),
                        "source": sources[proof["file"]]["source"], "reinvestAt": reinvestment})
    return actions, period, lower_price, upper_price


def bound_holding(ticker, spec, raw, sources, evidence, original, anchors, prior_rows, dates, policy, levels):
    first, entry, forecast, end = dates
    sid, exit_day = spec["securityId"], spec["transactionDate"]
    row = prior_rows[sid]
    anchor = anchors[sid]
    if ((anchor["ticker"], anchor["issuerId"], row["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed")
            or not entry < exit_day < forecast or spec["portfolioHorizon"] != end or row.get("documentedBounds")
            or any(item["act_symbol"] == ticker for item in original["splits"])):
        raise ValueError(f"Wrong starting state for {ticker}")
    for proof in (spec["completion"], spec["agreement"]):
        ORDINARY["verify_terms"](raw, proof)
    distribution, payouts, lower_price, upper_price = legacy_dividends(ticker, spec, raw, sources, original,
                                                                          evidence["marketSource"], first, exit_day)
    fill, decision, _ = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    cash = Decimal(spec["cashPerShare"])
    cvr = spec.get("contingentRight")
    upside = Decimal(0)
    if cvr:
        ORDINARY["verify_terms"](raw, cvr)
        upside = Decimal(cvr["capPerShare"])
    fees = {key: Decimal(policy["wealth"][key]) / 10000 for key in ("entryBps", "exitBps", "reinvestmentBps")}
    reinvest_cost = 1 + fees["reinvestmentBps"]
    max_units = prod(1 + amt / (lower_price[day] * reinvest_cost) for day, amt in payouts.items() if day > entry) / (
        Decimal(str(fill["close"])) * (1 + fees["entryBps"]))
    possible = [day for day in levels if exit_day < day <= end]
    max_growth = max(Decimal(1), max(levels[end] / levels[day] * (1 - fees["exitBps"]) / reinvest_cost for day in possible))
    upper = (cash + upside) * max_units * max_growth
    bounds = {"lowerNetGrowth": 0, "upperNetGrowth": nextafter(float(upper), inf),
              "source": sources[spec["agreement"]["file"]]["source"]}
    event = {"type": "exit", "session": exit_day, "securityId": sid,
             "source": sources[spec["completion"]["file"]]["source"], "cash": {"dollarsPerOld": float(cash)}}

    def path(start):
        return {"status": "filled", "entry": start, "actions": [*distribution, event], "endQuotes": {}}

    reason = "cash-and-contingent-right-receipts-unresolved" if cvr else "cash-consideration-verified-settlement-timing-unresolved"
    row.update({"reason": reason, "fromDecision": path(decision), "fromExecution": path(fill), "documentedBounds": bounds,
                "cashEntitlement": {"session": exit_day, "dollarsPerOld": float(cash)}})
    return {"securityId": sid, "transactionDate": exit_day, "cashPerShare": str(cash), "contingentRightCap": str(upside),
            "cashCount": len(distribution), "benchmarkSessions": len(possible), "firstPossibleReinvestment": possible[0],
            "lastPossibleReinvestment": possible[-1], "bounds": bounds,
            "disputedDividendCloses": {day: {"low": str(price), "high": str(upper_price[day])} for day, price in lower_price.items()
                                       if price != upper_price[day]}, "payoutFilings": spec.get("payoutFilings", {})}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "delisted-cash-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "published-dividends-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    previous = read_archive(prior["archives"]["score"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Delisting terms belong to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "splits", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), policy["decisionQuote"]["revision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    benchmark = evidence["cashReinvestmentBenchmark"]
    levels = {r["session"]: Decimal(str(r["close"])) for r in benchmark["levels"]}
    if (benchmark["id"] != "SPY" or len(levels) != 1256 or (min(levels), max(levels)) != (dates[1], dates[3])
            or abs(levels[dates[3]] - Decimal(str(previous["strategies"]["incumbent-fair-value-gap"]["benchmarkGrowth"]))) > Decimal("1e-12")):
        raise ValueError("The registered daily SPY wealth path differs")
    indexed = {row["securityId"]: row for row in evidence["rows"]}
    positions = {t: bound_holding(t, spec, raw, plan["sources"], evidence, original, anchors, indexed, dates, policy, levels)
                 for t, spec in plan["positions"].items()}
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["delistedCashSupplement"] = provenance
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
    before, after = ({r["securityId"]: r for r in doc["rows"]} for doc in (previous, report))
    expected_ids = {v["securityId"] for v in positions.values()}
    if before.keys() != after.keys() or {sid for sid in after if before[sid] != after[sid]} != expected_ids:
        raise ValueError("A holding outside the registration changed")
    for name, strategy in report["strategies"].items():
        old = previous["strategies"][name]
        if name != "eligible-equal-weight" and old != strategy:
            raise ValueError(f"The original ranked portfolio {name} changed")
        for key in ("intended", "benchmarkGrowth", "benchmarkCoverageWeight", "observedWeight"):
            if strategy[key] != old[key]:
                raise ValueError(f"The frozen strategy or observed result differs for {name}")
    if any(after[sid][key]["status"] != "unresolved" for sid in expected_ids for key in ("fromDecision", "fromExecution")):
        raise ValueError("An interval was counted as a fully observed outcome")
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "positions": positions, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
