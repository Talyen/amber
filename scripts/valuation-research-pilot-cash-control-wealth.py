"""Reconcile the next equal-weight batch and the last Walgreens reinvestment closes."""

import argparse
from collections import defaultdict
from decimal import Decimal
import json
from math import inf, nextafter, prod
from pathlib import Path
import runpy
import subprocess
from urllib.parse import urlsplit

ORDINARY = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-continuing-cash.py"))
EVENTS = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-shared-corporate-actions.py"))
RANKED = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-ranked-bounds.py"))
PILOT, SHARED, checked, checksum, archive, read_archive, quoted = (
    ORDINARY[k] for k in ("PILOT", "SHARED", "checked", "checksum", "archive", "read_archive", "quoted")
)

def price_series(raw, spec, sources):
    file, ticker = spec["history"], spec["ticker"]
    source = urlsplit(sources[file]["source"])
    doc = json.loads(raw[file], parse_float=Decimal)
    if (source.scheme, source.hostname, source.path, doc["status"]) != (
            "https", "api.stockanalysis.com", f"/api/symbol/s/{ticker}/history", 200):
        raise ValueError(f"Unexpected price source for {ticker}")
    prices = {}
    for row in doc["data"]:
        day = row["t"]
        if (not ORDINARY["DATE"].fullmatch(day) or day in prices or row["v"] <= 0
                or not 0 < row["l"] <= row["c"] <= row["h"]):
            raise ValueError(f"Invalid daily price for {ticker} on {day}")
        prices[day] = Decimal(row["c"])
    if len(prices) != spec["expectedDailyRows"] or (min(prices), max(prices)) != tuple(spec["dailyRange"]):
        raise ValueError(f"Incomplete historical price series for {ticker}")
    return prices


def resolve_walgreens(plan, raw, original, evidence, anchors, dates, policy):
    spec = plan["walgreens"]
    sid = spec["securityId"]
    rows = [row for row in evidence["rows"] if row["securityId"] == sid]
    row, = rows
    if row["reason"] != "dividend-reinvestment-closes-bounded":
        raise ValueError("Wrong prior Walgreens disposition")
    registration = checked(PILOT / "ranked-portfolio-bounds-registration.json", spec["boundRegistrationSha256"])
    prior = json.loads(registration)
    if prior["securityId"] != sid or any(prior["sources"][file] != plan["sources"][file] for file in prior["sources"]):
        raise ValueError("The prior Walgreens sources changed")
    original_range = row["documentedBounds"]
    previous = RANKED["walgreens"](prior, raw, original, evidence, anchors, dates, policy)
    if row["documentedBounds"] != original_range:
        raise ValueError("The Walgreens bounds must reproduce before admitting new prices")
    prices = price_series(raw, spec, plan["sources"])
    actions = row["fromExecution"]["actions"]
    archived = {a["session"]: Decimal(str(a["reinvestAt"]["close"])) for a in actions if a["reinvestAt"]}
    overlap = archived.keys() & prices.keys()
    if len(overlap) < 14 or any(prices[day] != archived[day] for day in overlap):
        raise ValueError("Walgreens closes disagree with the established price basis")
    _, table, _ = ORDINARY["REGULAR"]["source_tables"]({"wba-batch-digrin.htm": raw["wba-digrin.htm"]}, "WBA", {})
    recovered = {}
    if previous["quarterlyCloseRanges"].keys() != spec["expectedRecoveredCloses"].keys():
        raise ValueError("Walgreens missing-price inventory differs")
    for day, limits in previous["quarterlyCloseRanges"].items():
        close = prices[day]
        expected = Decimal(spec["expectedRecoveredCloses"][day])
        if close != table[day] or close != expected or not Decimal(limits["low"]) <= close <= Decimal(limits["high"]):
            raise ValueError(f"Walgreens ex-dividend close disagrees on {day}")
        recovered[day] = str(close)
    for label in ("fromDecision", "fromExecution"):
        path = row[label]
        mark = path["endQuotes"][sid]
        if Decimal(str(mark["close"])) != prices[mark["session"]]:
            raise ValueError(f"Walgreens terminal close differs on {mark['session']}")
        for action in path["actions"]:
            day = action["session"]
            if action["reinvestAt"] is None:
                action["reinvestAt"] = quoted(day, prices[day], plan["sources"][spec["history"]]["source"])
    row["reason"] = None
    del row["documentedBounds"]
    return {"securityId": sid, "observed": True, "cashDistributions": len(actions),
            "recoveredCloses": recovered, "comparedEstablishedExDates": sorted(overlap),
            "previousBounds": original_range}


def merger_payouts(plan, raw, original, evidence, spec, first, entry, action_date):
    ticker = spec["ticker"]
    if proof := spec.get("noCash"):
        EVENTS["verify_terms"](raw, proof)
        payments, _, _ = ORDINARY["REGULAR"]["source_tables"](
            {f"{ticker.lower()}-batch-digrin.htm": raw[spec["legacyCash"]]}, ticker, {}
        )
        if any(r["act_symbol"] == ticker for r in original["dividends"]) or any(
                first < day < action_date for day in payments):
            raise ValueError(f"Unexpected cash distributions for {ticker}")
        return [], {}
    if extra := spec.get("newDividend"):
        for proof in extra["proof"]:
            EVENTS["verify_terms"](raw, proof)
        historic = price_series(raw, spec, plan["sources"])
        entry_close, = [row for row in original["closes"] if row["act_symbol"] == ticker and row["date"] == entry]
        if historic[entry] != Decimal(entry_close["close"]):
            raise ValueError(f"Unverified price basis for {ticker}")
        independent = RANKED["PRIOR"]["REPLAY"]["archived_closes"](raw[extra["otherPrices"]])
        day = extra["day"]
        price = historic[day]
        archived = SHARED["quote_rows"]([r for r in original["dividends"] if r["act_symbol"] == ticker], "ex_date")
        if (price != Decimal(extra["close"]) or independent[day] != price
                or not all(historic[when] == value for (_, when), value in archived.items())):
            raise ValueError(f"Unverified additional dividend close for {ticker}")
        alias = {f"{ticker.lower()}-batch-digrin.htm": raw[spec["legacyCash"]]}
        payments, marks, _ = ORDINARY["REGULAR"]["source_tables"](alias, ticker, {})
        cash = {r["ex_date"]: Decimal(r["amount"]) for r in original["dividends"] if r["act_symbol"] == ticker}
        if day in cash:
            raise ValueError(f"Additional dividend already exists for {ticker}")
        cash[day] = Decimal(extra["amount"])
        if payments[day] != (cash[day], extra["paid"]):
            raise ValueError(f"Additional dividend amount or payment date differs for {ticker}")
        before = {when: amount for when, (amount, _) in payments.items() if first < when < action_date}
        if cash != before or len(cash) != spec["legacyCashCount"]:
            raise ValueError(f"Unreconciled dividend inventory for {ticker}")
        prices = {when: value for (_, when), value in archived.items()}
        if any(prices[when] != marks[when] for when in prices):
            raise ValueError(f"Archived dividend close differs for {ticker}")
        prices[day] = price
        filed = EVENTS["cash_filings"](raw, spec, payments, {}, cash)
        quote_sources = dict.fromkeys(cash, evidence["marketSource"])
        quote_sources[day] = plan["sources"][spec["history"]]["source"]
        actions = EVENTS["cash_actions"](spec["securityId"], cash, prices,
                                         lambda d: plan["sources"][filed[d]["file"]]["source"], quote_sources)
        return actions, filed
    payouts, _, filings = EVENTS["legacy_cash"](raw, plan, original, ticker, spec, first, action_date, evidence["marketSource"])
    return payouts, filings


def bound_cash_merger(plan, raw, original, evidence, anchors, dates, policy, spec):
    sid, ticker = spec["securityId"], spec["ticker"]
    row, = [r for r in evidence["rows"] if r["securityId"] == sid]
    first, entry, forecast, end = dates
    action_date, dollars = spec["mergerDate"], Decimal(spec["mergerCash"])
    preserved_entitlement = {"session": action_date, "dollarsPerOld": float(dollars)}
    anchor = anchors[sid]
    if ((anchor["ticker"], anchor["issuerId"], row["reason"]) != (ticker, spec["issuerId"], spec["priorReason"])
            or row.get("documentedBounds") or not entry < action_date < forecast or dollars <= 0
            or row.get("cashEntitlement", preserved_entitlement) != preserved_entitlement
            or any(r["act_symbol"] == ticker for r in original["splits"])):
        raise ValueError(f"Wrong share class or previous acquisition terms for {ticker}")
    for item in (spec["completion"], spec["agreement"]):
        EVENTS["verify_terms"](raw, item)
    fill, decision, _ = EVENTS["check_fill"](row, original, ticker, first, entry, anchor)
    payouts, filings = merger_payouts(plan, raw, original, evidence, spec, first, entry, action_date)
    benchmark = plan["verifiedBenchmark"]
    if abs(benchmark[end] - Decimal(str(row["benchmarkGrowthFromExecution"]))) > Decimal("1e-12"):
        raise ValueError(f"Incorrect benchmark assignment for {ticker}")
    fees = {key: Decimal(policy["wealth"][key]) / 10000 for key in ("entryBps", "exitBps", "reinvestmentBps")}
    reinvestment = 1 + fees["reinvestmentBps"]
    units = prod(1 + Decimal(str(payment["amount"])) / (
        Decimal(str(payment["reinvestAt"]["close"])) * reinvestment) for payment in payouts) / (Decimal(str(fill["close"])) * (1 + fees["entryBps"]))
    candidate = sorted(day for day in benchmark if action_date < day <= end)
    factor = max(Decimal(1), max(benchmark[end] / benchmark[day] * (1 - fees["exitBps"]) / reinvestment for day in candidate))
    cash_ceiling = units * dollars * factor
    source = plan["sources"][spec["completion"]["file"]]["source"]
    event = {"type": "exit", "session": action_date, "securityId": sid,
             "source": source, "cash": {"dollarsPerOld": float(dollars)}}

    def path(initial):
        return {"status": "filled", "entry": initial, "actions": payouts + [event], "endQuotes": {}}

    bounds = {"lowerNetGrowth": 0, "upperNetGrowth": nextafter(float(cash_ceiling), inf),
              "source": plan["sources"][spec["agreement"]["file"]]["source"]}
    row.update({"reason": "cash-consideration-verified-settlement-timing-unresolved",
                "fromDecision": path(decision), "fromExecution": path(fill), "documentedBounds": bounds,
                "cashEntitlement": preserved_entitlement})
    return {"securityId": sid, "observed": False, "cashDistributions": len(payouts), "cashFilingEvidence": filings,
            "cashPerOldShare": str(dollars), "legalEffectiveSession": action_date,
            "firstPossibleReinvestmentSession": candidate[0], "lastPossibleReinvestmentSession": candidate[-1],
            "benchmarkSessions": len(candidate), "documentedNetGrowthBounds": bounds,
            "verifiedAdditionalDividend": spec.get("newDividend", {}).get("day")}


def verify_changes(current, previous, positions):
    before = {r["securityId"]: r for r in previous["rows"]}
    after = {r["securityId"]: r for r in current["rows"]}
    expected = {pos["securityId"] for pos in positions.values()}
    if after.keys() != before.keys() or {sid for sid in after if after[sid] != before[sid]} != expected:
        raise ValueError("A holding outside the registration changed")
    walgreens = positions["WBA"]
    observed = after[walgreens["securityId"]]["fromExecution"]["net"]
    prior = walgreens["previousBounds"]
    if not prior["lowerNetGrowth"] <= observed <= prior["upperNetGrowth"]:
        raise ValueError("Walgreens outcome escaped the previous documented interval")
    for key, strategy in current["strategies"].items():
        old = previous["strategies"][key]
        for field in ("intended", "benchmarkGrowth", "benchmarkCoverageWeight"):
            if strategy[field] != old[field]:
                raise ValueError("The frozen portfolio or its benchmark changed")
        if key != "eligible-equal-weight":
            interval, old_range = strategy["documentedNetGrowthBounds"], old["documentedNetGrowthBounds"]
            if (interval["lowerNetGrowth"] + 1e-12 < old_range["lowerNetGrowth"]
                    or interval["upperNetGrowth"] - 1e-12 > old_range["upperNetGrowth"]):
                raise ValueError("A previously bounded ranked tail expanded")
    for pos in positions.values():
        row = after[pos["securityId"]]
        expected_status = "observed" if pos.get("observed", True) else "unresolved"
        if any(row[k]["status"] != expected_status for k in ("fromDecision", "fromExecution")):
            raise ValueError(f"Unexpected payoff status for {pos['securityId']}")
        if expected_status == "observed":
            pos["executionNetGrowth"] = row["fromExecution"]["net"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "cash-control-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "shared-corporate-actions-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Cash control supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    market_revision = policy["decisionQuote"]["revision"]
    anchors = {r["securityId"]: r for r in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "splits", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), market_revision))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    xml, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(xml, evidence["terminalHoldingsSha256"])
    positions = ORDINARY["add_paths"](plan, raw, original, fund, evidence, anchors, dates)
    positions["WBA"] = resolve_walgreens(plan, raw, original, evidence, anchors, dates, policy)
    previous = read_archive(prior["archives"]["score"])
    expected_benchmark = Decimal(str(previous["strategies"]["incumbent-fair-value-gap"]["benchmarkGrowth"]))
    plan["verifiedBenchmark"] = EVENTS["MARKET_BOUNDS"]["benchmark"](
        plan["benchmark"], raw, original, dates[1], dates[3], expected_benchmark
    )
    for ticker, merger in plan["cashMergers"].items():
        positions[ticker] = bound_cash_merger(plan, raw, original, evidence, anchors, dates, policy, merger)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["cashControlWealthSupplement"] = provenance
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
    verify_changes(report, previous, positions)
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"],
               "materialMarginPctPoints": policy["wealth"]["materialDifferenceAnnualizedPctPoints"],
               "supplement": provenance, "coverage": report["coverage"], "positions": positions, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
