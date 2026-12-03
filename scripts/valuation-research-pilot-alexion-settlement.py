"""Replay Alexion's closing proceeds and the original AstraZeneca ADS marks."""

import argparse
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from decimal import Decimal
import json
from pathlib import Path
import runpy
import subprocess
from zoneinfo import ZoneInfo

TERMINAL = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-terminal-continuity.py"))
CASH, PILOT, SHARED, checked, checksum, archive, read_archive, quoted = (
    TERMINAL[k] for k in ("CASH", "PILOT", "SHARED", "checked", "checksum", "archive", "read_archive", "quoted")
)
BENCHMARK = CASH["EVENTS"]["MARKET_BOUNDS"]


def attach_benchmark(evidence, registration, source_plan, raw, original, previous, dates):
    decision, entry, _, end = dates
    sources = registration["sources"]
    expected = Decimal(str(previous["strategies"]["incumbent-fair-value-gap"]["benchmarkGrowth"]))
    levels = BENCHMARK["benchmark"](source_plan, raw, original, entry, end, expected)
    schedule = registration["schedule"]
    for proof in schedule["filings"]:
        TERMINAL["ORDINARY"]["verify_terms"](raw, proof)
    beginning, first_checked = date.fromisoformat(decision), date.fromisoformat(source_plan["calendarFrom"])
    early_dates = [beginning + timedelta(days=i) for i in range((first_checked - beginning).days)]
    nominal_early_sessions = {d.isoformat() for d in early_dates if d.weekday() < 5} - set(schedule["earlyWindowHolidays"])
    chart, _ = BENCHMARK["series"](raw[source_plan["daily"]], {"ticker": "SPY", "exchange": "PCX"})
    if nominal_early_sessions != {d for d in chart if decision <= d < first_checked.isoformat()}:
        raise ValueError("Early NYSE calendar and positive-volume sessions disagree")
    sessions = sorted({decision, *levels})
    if sessions[1] != entry or set(schedule["earlyCloses"]) - set(sessions):
        raise ValueError("Registered NYSE close is absent from the benchmark sessions")
    eastern = ZoneInfo("America/New_York")
    early_closes = set(schedule["earlyCloses"])
    calendar_source = " | ".join(sources[p["file"]]["source"] for p in schedule["filings"])
    evidence["exchangeSchedule"] = {
        "from": decision, "through": end, "source": calendar_source,
        "sessions": [{"date": day, "closeAt": datetime.combine(date.fromisoformat(day),
                        time(13 if day in early_closes else 16), eastern).isoformat()} for day in sessions],
    }
    quote_source = sources[source_plan["daily"]]["source"]
    evidence["cashReinvestmentBenchmark"] = {
        "id": "SPY", "convention": "total-return-index", "source": quote_source,
        "levels": [quoted(day, level, quote_source) for day, level in levels.items()],
    }
    return levels


def settle(evidence, registration, plan, raw, levels, dates, revision):
    position = registration["position"]
    sid, child = plan["securityId"], plan["successor"]["securityId"]
    row, = [row for row in evidence["rows"] if row["securityId"] == sid]
    if row["reason"] != "mixed-merger-cash-receipt-date-unresolved" or sid != position["securityId"]:
        raise ValueError("Wrong previous Alexion settlement disposition")
    for proof in position["receiptFilings"]:
        TERMINAL["ORDINARY"]["verify_terms"](raw, proof)
    received = position["receivedDate"]
    if received != plan["effectiveSession"] or received not in levels:
        raise ValueError("The settlement date differs from the documented close")
    reopen = next(day for day in levels if day > received)
    if reopen != position["nextBenchmarkSession"]:
        raise ValueError("SPY reinvestment is outside the registered next session")
    market_file = position["adsPrices"]
    market_rows = SHARED["dolt_rows"](raw[market_file], revision)
    marks = SHARED["quote_rows"](market_rows, "date")
    expected_sessions = set(position["dividendSessions"]) | set(dates[2:])
    if len(market_rows) != len(expected_sessions) or set(marks) != {("AZN", day) for day in expected_sessions}:
        raise ValueError("Unexpected original ADS close inventory")

    prior_bounds = row.pop("documentedBounds")
    receipt_source = registration["sources"][position["receiptFilings"][0]["file"]]["source"]
    price_source = registration["sources"][market_file]["source"]
    reinvestment = quoted(reopen, levels[reopen], evidence["cashReinvestmentBenchmark"]["source"])
    for path_name, end in zip(("fromDecision", "fromExecution"), dates[2:]):
        path = row[path_name]
        transaction, *dividends = path["actions"]
        if (transaction["type"], transaction["securityId"], transaction["session"],
                Decimal(str(transaction["cash"]["dollarsPerOld"])), transaction["successor"]) != (
                "exit", sid, received, Decimal(plan["cashPerOld"]),
                {"securityId": child, "sharesPerOld": float(plan["sharesPerOld"])}):
            raise ValueError("Alexion action differs from the pinned mixed-merger terms")
        if (sorted(d["session"] for d in dividends) != position["dividendSessions"]
                or any(d["type"] != "dividend" or d["securityId"] != child for d in dividends)):
            raise ValueError("Unexpected ADS payout inventory")
        for dividend in dividends:
            day = dividend["session"]
            price = marks[("AZN", day)]
            if Decimal(str(dividend["reinvestAt"]["close"])) != price:
                raise ValueError(f"Disputed nominal ADS close on {day}")
            dividend["reinvestAt"] = quoted(day, price, price_source)
        if (set(path["endQuotes"]) != {child} or path["endQuotes"][child]["session"] != end
                or Decimal(str(path["endQuotes"][child]["close"])) != marks[("AZN", end)]):
            raise ValueError("Prior exit mark differs from the nominal ADS close")
        transaction["source"] = receipt_source
        transaction["cash"].update({"receivedDate": received, "benchmarkAtReceipt": reinvestment})
    row["reason"] = None
    return {"securityId": sid, "successorSecurityId": child, "cashPerOld": plan["cashPerOld"],
            "sharesPerOld": plan["sharesPerOld"], "receivedDate": received, "benchmarkReinvestmentSession": reopen,
            "benchmarkReinvestmentLevel": str(levels[reopen]), "verifiedAdsCloses": {day: str(marks[("AZN", day)])
            for day in sorted(expected_sessions)}, "priorDocumentedNetGrowthBounds": prior_bounds}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "alexion-settlement-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "terminal-continuity-wealth-receipt.json", plan["priorReceiptSha256"]))
    earlier = json.loads(checked(PILOT / "mixed-merger-bounds-registration.json", plan["mixedMergerRegistrationSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    previous = read_archive(prior["archives"]["score"])
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    if (plan["schemaVersion"] != 1 or plan["decisionManifestSha256"] != evidence["decisionManifestSha256"]
            or any(plan["sources"][earlier["benchmark"][k]] != earlier["sources"][earlier["benchmark"][k]]
                   for k in ("daily", "crossCheck"))):
        raise ValueError("Settlement evidence belongs to another decision or benchmark")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    revision = policy["decisionQuote"]["revision"]
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), revision))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    sessions = attach_benchmark(evidence, plan, earlier["benchmark"], raw, original, previous, dates)
    position = settle(evidence, plan, earlier["positions"]["ALXN"], raw, sessions, dates, revision)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["alexionSettlementSupplement"] = provenance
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
    result = json.loads(score)
    sid = position["securityId"]
    before = {r["securityId"]: r for r in previous["rows"]}
    after = {r["securityId"]: r for r in result["rows"]}
    if before.keys() != after.keys() or {key for key in after if before[key] != after[key]} != {sid}:
        raise ValueError("A security other than Alexion changed")
    for key, strategy in result["strategies"].items():
        for field in ("intended", "benchmarkGrowth", "benchmarkCoverageWeight"):
            if strategy[field] != previous["strategies"][key][field]:
                raise ValueError(f"The frozen strategy or benchmark changed for {key}")
    position["wealth"] = {key: after[sid][key] for key in ("fromDecision", "fromExecution")}
    bounds = position["priorDocumentedNetGrowthBounds"]
    if (any(value["status"] != "observed" for value in position["wealth"].values())
            or not bounds["lowerNetGrowth"] <= position["wealth"]["fromExecution"]["net"] <= bounds["upperNetGrowth"]):
        raise ValueError("Alexion wealth is unresolved or contradicts its prior interval")
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"],
               "supplement": provenance, "coverage": result["coverage"], "positions": {"ALXN": position}, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
