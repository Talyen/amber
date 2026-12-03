"""Bound the Walgreens reinvestments and compare the frozen ranked portfolios."""

import argparse
from collections import defaultdict
from datetime import date
from decimal import Decimal
from itertools import combinations
import json
from math import inf, nextafter, prod
from pathlib import Path
import re
import runpy
import subprocess

PRIOR = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-cash-disputes.py"))
PILOT, SHARED, DIVIDENDS = (PRIOR[key] for key in ("PILOT", "SHARED", "DIVIDENDS"))
checked, checksum, archive, read_archive, quoted = (
    PRIOR[key] for key in ("checked", "checksum", "archive", "read_archive", "quoted"))


def schwab_mark(body, label, index):
    report = subprocess.check_output(["pdftotext", "-layout", "-", "-"], input=body).decode()
    marks = re.findall(r"WALGREENS BOOTS ALLIANCE INC COM \(WBA\)\s+-?[\d.]+%\s+\$([\d.]+)\s+\$([\d.]+)", report)
    if f"For the period of {label}" not in report or len(marks) != 1:
        raise ValueError("Schwab report does not substantiate the trading session and share class")
    return Decimal(marks[0][index])


def walgreens(plan, raw, original, evidence, anchors, dates, policy):
    sid, ticker = plan["securityId"], plan["ticker"]
    decision, entry, forecast_end, end = dates
    anchor = anchors[sid]
    row, = [item for item in evidence["rows"] if item["securityId"] == sid]
    if anchor["issuerId"] != plan["issuerId"] or not row["terminalClassCorroborated"]:
        raise ValueError("Walgreens share class must already be corroborated")
    if any(item["act_symbol"] == ticker for item in original["splits"]):
        raise ValueError("A Walgreens split requires review")
    fill = row["fromExecution"]["entry"]
    listed = PRIOR["REPLAY"]["archived_closes"](raw["wba-cx.htm"])
    historical = SHARED["quote_rows"](original["closes"], "date")
    for day in (forecast_end, end):
        if listed[day] != historical[(ticker, day)]:
            raise ValueError(f"Disagreeing Walgreens terminal close on {day}")
    if Decimal(str(fill["close"])) != historical[(ticker, entry)]:
        raise ValueError("The Walgreens fill does not match the original close")

    _, dividends = PRIOR["published_dividends"](raw["wba-digrin.htm"], True)
    cash = {day: amt for day, amt in sorted(dividends.items()) if decision < day <= end}
    filing_matches = DIVIDENDS["issuer_periods"](
        raw["wba-facts.json"], plan["issuerId"], dividends, plan["firstFilingPeriod"], end)
    support = {day: filing_matches[day] for day in cash if day in filing_matches}
    archived_cash = {item["ex_date"]: Decimal(item["amount"]) for item in original["dividends"]
                     if item["act_symbol"] == ticker}
    if (cash.keys() != support.keys() or cash.keys() - archived_cash.keys() != {plan["newDividend"]}
            or archived_cash.keys() - cash.keys()
            or any(abs(cash[day] - amt) > PRIOR["ROUNDING"] for day, amt in archived_cash.items())):
        raise ValueError("Walgreens dividends do not agree with the filed amounts or original cash coverage")
    for name, pattern in plan["filingChecks"].items():
        DIVIDENDS["confirm_filing"](raw, {"file": name, "pattern": pattern})

    exact = {day: close for (symbol, day), close in
             SHARED["quote_rows"](original["dividends"], "ex_date").items() if symbol == ticker}
    providers = dict.fromkeys(exact, evidence["marketSource"])
    for day, check in plan["schwabCloses"].items():
        exact[day] = schwab_mark(raw[check["file"]], check["period"], check["column"])
        providers[day] = plan["sources"][check["file"]]["source"]
    for day in exact.keys() & listed.keys():
        if exact[day] != listed[day]:
            raise ValueError(f"Walgreens close differs from ChartExchange on {day}")
    if cash.keys() - exact.keys() != plan["quarterlyRanges"].keys() or exact.keys() - cash.keys():
        raise ValueError("Unexpected Walgreens ex-date price coverage")

    filing = raw["wba-morgan-quarterly.htm"]
    DIVIDENDS["confirm_filing"](raw, {"file": "wba-morgan-quarterly.htm",
        "pattern": r"published high and low closing prices of, as well as dividends on, the underlying stock for each quarter"})
    cells = PRIOR["TRACK"]["REPLAY"]["table"](filing)
    start, = [i for i, cell in enumerate(cells) if cell ==
              ["Common Stock of Walgreens Boots Alliance, Inc. (CUSIP 931427108)", "High ($)", "Low ($)", "Dividends ($)"]]
    ranges = {}
    for day, spec in plan["quarterlyRanges"].items():
        month = date.fromisoformat(day).month
        year_index, = [i for i in range(start + 1, start + 20) if cells[i] == [day[:4]]]
        label, high, low, dividend = cells[year_index + (month + 2) // 3]
        if label != spec or Decimal(dividend) != cash[day] or not 0 < Decimal(low) <= Decimal(high):
            raise ValueError(f"Walgreens quarter does not substantiate the close bounds for {day}")
        ranges[day] = (Decimal(low), Decimal(high))

    fee = {key: Decimal(policy["wealth"][key]) / 10000 for key in ("entryBps", "exitBps", "reinvestmentBps")}
    position_bounds = []
    for index in (1, 0):
        units = prod(1 + amount / ((exact[day] if day in exact else ranges[day][index]) *
                                    (1 + fee["reinvestmentBps"])) for day, amount in cash.items())
        position_bounds.append(units * listed[end] * (1 - fee["exitBps"]) /
                               (Decimal(str(fill["close"])) * (1 + fee["entryBps"])))
    source = plan["sources"]["wba-morgan-quarterly.htm"]["source"]
    bounds = {"lowerNetGrowth": nextafter(float(position_bounds[0]), -inf),
              "upperNetGrowth": nextafter(float(position_bounds[1]), inf), "source": source}
    actions = [{"type": "dividend", "securityId": sid, "session": day, "amount": float(amount),
                "source": plan["sources"]["wba-digrin.htm"]["source"],
                "reinvestAt": quoted(day, exact[day], providers[day]) if day in exact else None}
               for day, amount in cash.items()]

    def path(start_quote, stop):
        return {"status": "filled", "entry": start_quote, "actions": actions,
                "endQuotes": {sid: quoted(stop, listed[stop], plan["sources"]["wba-cx.htm"]["source"])}}

    row.update({"reason": "dividend-reinvestment-closes-bounded",
                "fromDecision": path(quoted(decision, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), forecast_end),
                "fromExecution": path(fill, end), "documentedBounds": bounds})
    return {"securityId": sid, "documentedNetGrowthBounds": bounds,
            "quarterlyCloseRanges": {day: {"low": str(low), "high": str(high)} for day, (low, high) in ranges.items()},
            "dividendFilingMatches": support}


def excess_bounds(report, evidence, years, margin):
    all_bounds = {row["securityId"]: (row["documentedBounds"]["lowerNetGrowth"], row["documentedBounds"]["upperNetGrowth"])
                  for row in evidence["rows"] if "documentedBounds" in row}
    exponent = 1 / years
    ranks = {name: strategy for name, strategy in report["strategies"].items() if name != "eligible-equal-weight"}
    known, exposure, growth = {}, {}, {}
    for name, strategy in ranks.items():
        bounds = strategy["documentedNetGrowthBounds"]
        if bounds is None or strategy["benchmarkGrowth"] is None:
            raise ValueError(f"Ranked portfolio remains unbounded: {name}")
        known[name] = strategy["knownNetContribution"]
        exposure[name] = {order["securityId"]: order["weight"] for order in strategy["intended"]
                          if order["securityId"] in all_bounds}
        growth[name] = (bounds["lowerNetGrowth"], bounds["upperNetGrowth"])

    def interval(low, high):
        return {"lowerPctPoints": low, "upperPctPoints": high,
                "clearsMaterialMarginThroughout": low >= margin, "belowMaterialMarginThroughout": high < margin}

    benchmark_spreads = {name: interval(*(100 * (value ** exponent - ranks[name]["benchmarkGrowth"] ** exponent)
                                           for value in values)) for name, values in growth.items()}
    paired = []
    for a, b in combinations(ranks, 2):
        left, right = [known[a], known[a]], [known[b], known[b]]
        for sid in sorted(exposure[a].keys() | exposure[b].keys()):
            wa, wb = exposure[a].get(sid, 0), exposure[b].get(sid, 0)
            # Bound the partial derivative of the annualized spread using the full wealth ranges.
            slope_min = wa * growth[a][1] ** (exponent - 1) - wb * growth[b][0] ** (exponent - 1)
            slope_max = wa * growth[a][0] ** (exponent - 1) - wb * growth[b][1] ** (exponent - 1)
            low, high = all_bounds[sid]
            if slope_max <= 0:
                low, high = high, low
            elif slope_min < 0:
                raise ValueError(f"The shared outcome for {sid} can reverse the spread derivative")
            for index, value in enumerate((low, high)):
                left[index] += wa * value
                right[index] += wb * value
        lower, upper = (100 * (x ** exponent - y ** exponent) for x, y in zip(left, right))
        paired.append({"strategy": a, "reference": b, **interval(lower, upper)})
    return benchmark_spreads, paired


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "ranked-portfolio-bounds-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "mixed-merger-bounds-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Bound evidence belongs to another registration")
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in {"closes", "dividends", "splits"}:
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), policy["decisionQuote"]["revision"]))
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    position = walgreens(plan, raw, original, evidence, anchors, dates, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["rankedPortfolioBoundsSupplement"] = provenance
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
    report, previous = json.loads(score), read_archive(prior["archives"]["score"])
    sid = position["securityId"]
    if ([row for row in report["rows"] if row["securityId"] != sid] !=
            [row for row in previous["rows"] if row["securityId"] != sid]):
        raise ValueError("The supplement changed another holding")
    row, = [row for row in report["rows"] if row["securityId"] == sid]
    if any(row[k].get("reason") != "unverified-dividend" for k in ("fromDecision", "fromExecution")):
        raise ValueError("The scorer did not preserve the unobserved ex-date closes")
    if any(strategy["intended"] != previous["strategies"][name]["intended"] or
           strategy["observedWeight"] != previous["strategies"][name]["observedWeight"]
           for name, strategy in report["strategies"].items()):
        raise ValueError("Frozen orders or observed weight changed")
    years = (date.fromisoformat(dates[3]) - date.fromisoformat(dates[1])).days / 365.2425
    margin = policy["wealth"]["materialDifferenceAnnualizedPctPoints"]
    benchmark, pairs = excess_bounds(report, evidence, years, margin)
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"], "supplement": provenance,
               "coverage": report["coverage"], "position": position, "materialMarginPctPoints": margin,
               "rankedStrategies": {name: {"netGrowthBounds": report["strategies"][name]["documentedNetGrowthBounds"],
                                           "annualizedNetExcessVsSPY": spread} for name, spread in benchmark.items()},
               "pairedAnnualizedNetExcess": pairs,
               "eligibleEqualWeightBounds": report["strategies"]["eligible-equal-weight"]["documentedNetGrowthBounds"],
               "sourceObjects": refs,
               "sourceCodeSha256": {**prior["sourceCodeSha256"], Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
