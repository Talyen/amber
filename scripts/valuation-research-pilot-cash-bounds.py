"""Bound mixed-merger wealth without assigning an unverified cash receipt date."""

import argparse
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
import json
from math import inf, nextafter, prod
from pathlib import Path
import runpy
import subprocess

PRIOR_REPLAY = Path(__file__).with_name("valuation-research-pilot-replacements.py")
REPLAY = runpy.run_path(PRIOR_REPLAY)
PILOT, SHARED, DIVIDENDS, TRACK = (REPLAY[key] for key in ("PILOT", "SHARED", "DIVIDENDS", "TRACK"))
checked, checksum, archive, read_archive, match_price, quoted = (
    REPLAY[key] for key in ("checked", "checksum", "archive", "read_archive", "match_price", "quoted"))
series = REPLAY["COMMON"]["COMMON"]["series"]


def benchmark(plan, raw, original, entry, end, expected):
    prices, cash = series(raw[plan["daily"]], {"ticker": "SPY", "exchange": "PCX"})
    exchange = TRACK["nasdaq_closes"](raw[plan["crossCheck"]], "SPY")
    first = min(exchange)
    if first != plan["firstCrossCheckedSession"] or max(exchange) != end:
        raise ValueError("SPY daily coverage differs from the registration")
    if exchange.keys() != {day for day in prices if first <= day <= end}:
        raise ValueError("The two SPY session calendars disagree within the common window")
    for day, close in exchange.items():
        match_price(prices, close, "SPY", day)
    # An early window precedes the exchange archive. Check every scheduled weekday in it.
    start, stop = date.fromisoformat(plan["calendarFrom"]), date.fromisoformat(first)
    days = [start + timedelta(days=i) for i in range((stop - start).days)]
    expected_early = {d.isoformat() for d in days if d.weekday() < 5 and d.isoformat() not in plan["closedEarlyWindow"]}
    if expected_early != {day for day in prices if plan["calendarFrom"] <= day < first}:
        raise ValueError("The early SPY sessions do not match the registered exchange calendar")

    archived_cash = {row["ex_date"]: Decimal(row["amount"]) for row in original["dividends"] if row["act_symbol"] == "SPY"}
    archived_prices = SHARED["quote_rows"](original["dividends"], "ex_date")
    archived_closes = SHARED["quote_rows"](original["closes"], "date")
    if archived_cash.keys() != {day for day in cash if entry < day <= end}:
        raise ValueError("SPY dividend dates disagree")
    for day in archived_cash:
        match_price(prices, archived_prices[("SPY", day)], "SPY", day)
    for day in (entry, end):
        match_price(prices, archived_closes[("SPY", day)], "SPY", day)
    units, levels = Decimal(1) / prices[entry], {}
    for day, value in sorted(prices.items()):
        if entry <= day <= end:
            units *= 1 + archived_cash.get(day, Decimal(0)) / value
            levels[day] = units * value
    if abs(levels[end] - expected) > Decimal("0.000000000001"):
        raise ValueError("Daily SPY reconstruction does not reproduce the original benchmark")
    return levels


def filing_check(raw, name, pattern):
    DIVIDENDS["confirm_filing"](raw, {"file": name, "pattern": pattern})


def add_intervals(plan, raw, original, evidence, anchors, freeze, policy, levels):
    first, entry, forecast_end, end = (freeze[k][:10] for k in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    fee = {k: Decimal(policy["wealth"][k]) / 10000 for k in ("entryBps", "exitBps", "reinvestmentBps")}
    original_close = SHARED["quote_rows"](original["closes"], "date")
    original_ex = SHARED["quote_rows"](original["dividends"], "ex_date")
    sources = plan["sources"]
    indexed = {row["securityId"]: row for row in evidence["rows"]}
    observations = {}
    for ticker, spec in plan["positions"].items():
        sid, successor = spec["securityId"], spec["successor"]
        row, anchor = indexed[sid], anchors[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Unexpected frozen holding for {ticker}")
        if any(x["act_symbol"] == ticker for x in original["splits"]):
            raise ValueError(f"Unreviewed split for {ticker}")
        fill = row["fromExecution"]["entry"]
        if row["fromExecution"]["status"] != "filled" or fill["session"] != entry or Decimal(str(fill["close"])) != original_close[(ticker, entry)]:
            raise ValueError(f"Frozen entry differs for {ticker}")
        for item in spec["filings"]:
            filing_check(raw, item["file"], item["pattern"])
        session = spec["effectiveSession"]
        parent_cash = {r["ex_date"]: Decimal(r["amount"]) for r in original["dividends"] if r["act_symbol"] == ticker}
        if any(day >= session for day in parent_cash):
            raise ValueError(f"Old security cash persists beyond the transaction for {ticker}")
        if spec.get("parentDividendTable"):
            price, cash = REPLAY["original_dividends"](raw[spec["parentDividendTable"]], {"ticker": ticker})
            if parent_cash != {day: amount for day, amount in cash.items() if first < day < session}:
                raise ValueError(f"Old security dividend calendar differs for {ticker}")
            for day in parent_cash:
                match_price(price, original_ex[(ticker, day)], ticker, day)
        elif parent_cash:
            raise ValueError(f"Unreviewed cash on predecessor for {ticker}")

        child = successor["ticker"]
        child_quotes, child_cash = series(raw[successor["series"]], successor)
        child_cash = {day: amount for day, amount in child_cash.items() if session < day <= end}
        divisor = Decimal(successor.get("priceDivisor", 1))
        if divisor != 1:
            child_quotes = {day: (close / divisor).quantize(Decimal(".01")) for day, close in child_quotes.items()}
            child_cash = {day: amount / divisor for day, amount in child_cash.items()}
            listed = REPLAY["archived_closes"](raw[successor["closingPrices"]])
            if not any(d > end and listed[d] > 2 * listed[end] * Decimal("0.95") for d in listed if d >= successor["ordinaryShareTradingSince"]):
                raise ValueError("The public price chart does not span the ADS-to-ordinary change")
            secondary_px, secondary_cash = REPLAY["original_dividends"](raw[successor["dividendTable"]], successor)
            nominal_secondary = {day: a / divisor for day, a in secondary_cash.items() if session < day <= end}
            if nominal_secondary != child_cash:
                raise ValueError("ADS dividend amounts do not reconcile")
            price_differences = {day: str(secondary_px[day]) for day in child_cash if secondary_px[day] != child_quotes[day]}
            if price_differences != successor.get("rejectedDividendCloses", {}):
                raise ValueError("A published ADS ex-date discrepancy needs review")
        else:
            listed = TRACK["nasdaq_closes"](raw[successor["closingPrices"]], child)
            price_differences = {}
            if child_cash:
                raise ValueError(f"Unexpected successor cash for {child}")
        for day in (forecast_end, end):
            match_price(child_quotes, listed[day], child, day)
        final_mark = DIVIDENDS["REPLAY"]["terminal_13f"](raw, successor["cusip"], successor["terminal13F"], forecast_end)
        if abs(final_mark - listed[forecast_end]) > Decimal("0.01"):
            raise ValueError(f"Filed terminal class and price differ for {child}")

        parent = [{"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                   "source": evidence["marketSource"], "reinvestAt": quoted(day, original_ex[(ticker, day)], evidence["marketSource"])}
                  for day, amount in sorted(parent_cash.items())]
        child_id = successor["securityId"]
        amount = Decimal(spec["cashPerOld"])
        ratio = Decimal(spec["sharesPerOld"])
        action = {"type": "exit", "securityId": sid, "session": session, "source": sources[spec["closingFiling"]]["source"],
                  "successor": {"securityId": child_id, "sharesPerOld": float(ratio)}, "cash": {"dollarsPerOld": float(amount)}}
        child_actions = [{"type": "dividend", "securityId": child_id, "session": day, "amount": float(dividend),
                          "source": sources[successor["dividendTable"]]["source"],
                          "reinvestAt": quoted(day, child_quotes[day], sources[successor["series"]]["source"])}
                         for day, dividend in sorted(child_cash.items())]
        # Preserve the missing receipt date in the scored action even when the recovery is bounded.
        def path(start, stop):
            return {"status": "filled", "entry": start, "actions": parent + [action] + child_actions,
                    "endQuotes": {child_id: quoted(stop, listed[stop], sources[successor["closingPrices"]]["source"])}}

        initial = Decimal(str(fill["close"])) * (1 + fee["entryBps"])
        old_units = prod(1 + val / (original_ex[(ticker, day)] * (1 + fee["reinvestmentBps"]))
                         for day, val in parent_cash.items() if entry < day) / initial
        initial_stock = old_units * ratio * listed[end] * (1 - fee["exitBps"])
        stock_low = initial_stock * prod(
            1 + val / (max(child_quotes[d], Decimal(price_differences.get(d, child_quotes[d]))) *
                       (1 + fee["reinvestmentBps"])) for d, val in child_cash.items())
        stock_high = initial_stock * prod(
            1 + val / (min(child_quotes[d], Decimal(price_differences.get(d, child_quotes[d]))) *
                       (1 + fee["reinvestmentBps"])) for d, val in child_cash.items())
        cash_units = old_units * amount
        trading = sorted(day for day in levels if session < day <= end)
        if limit := spec.get("bookEntryBusinessDays"):
            latest = trading[limit - 1]
            sessions = trading[:limit + 1]
            factors = [levels[end] / levels[d] * (1 - fee["exitBps"]) / (1 + fee["reinvestmentBps"]) for d in sessions]
            low_factor, high_factor = min(factors), max(factors)
        else:
            latest = None
            sessions = trading
            # Unclaimed cash contributes zero by exit. Cash received at the final close can remain cash.
            low_factor = Decimal(0)
            high_factor = max(Decimal(1), max(levels[end] / levels[d] * (1 - fee["exitBps"]) /
                                             (1 + fee["reinvestmentBps"]) for d in sessions))
        low = nextafter(float(stock_low + cash_units * low_factor), -inf)
        high = nextafter(float(stock_high + cash_units * high_factor), inf)
        row.update({"reason": "mixed-merger-cash-receipt-date-unresolved", "terminalClassCorroborated": True,
                    "fromDecision": path(quoted(first, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), forecast_end),
                    "fromExecution": path(fill, end),
                    "documentedBounds": {"lowerNetGrowth": low, "upperNetGrowth": high,
                                         "source": sources[spec["contract"]]["source"]}})
        observations[ticker] = {"securityId": sid, "successorSecurityId": child_id, "cashPerOld": str(amount), "sharesPerOld": str(ratio),
                                "legalEffectiveSession": session, "latestBookEntryPaymentSession": latest,
                                "firstPossibleReinvestmentSession": sessions[0], "lastPossibleReinvestmentSession": sessions[-1],
                                "stockComponentNetGrowthLower": float(stock_low), "stockComponentNetGrowthUpper": float(stock_high),
                                "cashComponentNetGrowthLower": float(cash_units * low_factor),
                                "cashComponentNetGrowthUpper": float(cash_units * high_factor),
                                "documentedNetGrowthBounds": row["documentedBounds"],
                                "rejectedSecondaryDividendCloses": price_differences}
    return observations


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "mixed-merger-bounds-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "cash-disputes-wealth-receipt.json", plan["priorReceiptSha256"]))
    if plan["schemaVersion"] != 1 or prior["archives"]["evidence"] != plan["priorEvidence"]:
        raise ValueError("The supplement does not match the earlier evidence")
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    evidence = read_archive(plan["priorEvidence"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Outcome evidence belongs to another decision")
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    before = read_archive(prior["archives"]["score"])
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        original[name.split("-")[0]].extend(SHARED["dolt_rows"](checked(args.market / name, digest), policy["decisionQuote"]["revision"]))
    benchmark_end = Decimal(str(before["strategies"]["incumbent-fair-value-gap"]["benchmarkGrowth"]))
    levels = benchmark(plan["benchmark"], raw, original, freeze["scheduledEntryAt"][:10], freeze["portfolioExitAt"][:10], benchmark_end)
    bounds = add_intervals(plan, raw, original, evidence, anchors, freeze, policy, levels)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": plan["priorEvidence"]["rawSha256"]}
    evidence["mixedMergerBoundsSupplement"] = provenance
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
    old_rows = {row["securityId"]: row for row in before["rows"]}
    rows = {row["securityId"]: row for row in report["rows"]}
    if old_rows.keys() != rows.keys() or {sid for sid in rows if rows[sid] != old_rows[sid]} != {b["securityId"] for b in bounds.values()}:
        raise ValueError("The new evidence affected other holdings")
    bounded = {item["securityId"]: item["documentedNetGrowthBounds"]["lowerNetGrowth"] for item in bounds.values()}
    if any(rows[sid]["fromExecution"]["status"] != "unresolved" or rows[sid]["fromDecision"]["status"] != "unresolved" for sid in bounded):
        raise ValueError("The scorer treated a bounded date as an observed date")
    years = (date.fromisoformat(freeze["portfolioExitAt"][:10]) -
             date.fromisoformat(freeze["scheduledEntryAt"][:10])).days / 365.2425
    strategies = {}
    for name, strategy in report["strategies"].items():
        old = before["strategies"][name]
        if strategy["intended"] != old["intended"] or strategy["observedWeight"] != old["observedWeight"]:
            raise ValueError(f"Frozen orders or observed weight changed for {name}")
        if name == "eligible-equal-weight":
            continue
        floor = strategy["knownNetContribution"] + sum(o["weight"] * bounded.get(o["securityId"], 0) for o in strategy["intended"])
        reference = strategy["benchmarkGrowth"]
        min_excess = 100 * (floor ** (1 / years) - reference ** (1 / years))
        observed_only_excess = 100 * (strategy["knownNetContribution"] ** (1 / years) - reference ** (1 / years))
        strategies[name] = {"boundedWeight": strategy["boundedWeight"], "observedWeight": strategy["observedWeight"],
                            "documentedNetGrowthBounds": strategy["documentedNetGrowthBounds"],
                            "netGrowthFloor": floor, "benchmarkGrowth": reference,
                            "annualizedNetBenchmarkExcessFloorPctPoints": min_excess,
                            "observedOnlyAnnualizedNetBenchmarkExcessFloorPctPoints": observed_only_excess}
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "positions": bounds, "strategies": strategies,
               "cashBenchmark": {"dailySessions": len(levels), "terminalGrowth": str(levels[max(levels)])},
               "sourceObjects": refs,
               "sourceCodeSha256": {**prior["sourceCodeSha256"], Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
