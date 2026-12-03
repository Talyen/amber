"""Check pilot market-source coverage and prepare the same-roster delivery request."""

import argparse
import csv
from datetime import datetime
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy


PILOT = Path("research/valuation/pilots/spy-2020q2")
STORE = Path(".valuation-backtest/snapshots/objects")
PROSE = Path(__file__).with_name("read-valuation-bank-eps-notes.py")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def verified(path, sha):
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        raise ValueError(f"Invalid digest for {path.name}")
    raw = path.read_bytes()
    if digest(raw) != sha:
        raise ValueError(f"Source digest differs for {path.name}")
    return raw


def archive(body, existing=None):
    sha = digest(body)
    target = STORE / sha
    try:
        if existing is not None:
            os.link(existing, target)
        else:
            with target.open("xb") as output:
                output.write(body)
    except FileExistsError:
        verified(target, sha)
    return {"sha256": sha, "bytes": len(body)}


def sources(folder, manifest):
    receipts = json.loads((folder / manifest).read_bytes())
    for name, receipt in receipts.items():
        if not re.fullmatch(r"[a-z][a-z0-9-]+", name):
            raise ValueError(f"Unexpected qualification source {name}")
        packed_path = folder / (name + ".gz")
        packed = packed_path.read_bytes()
        raw = gzip.decompress(packed)
        if digest(raw) != receipt["rawSha256"]:
            raise ValueError(f"Invalid source content for {name}")
        yield name, receipt, raw, archive(packed, packed_path)


def sharadar_results(folder, from_date, entry_date):
    results = {}
    for name, receipt, raw, obj in sources(folder, "sharadar-probes.json"):
        if receipt["status"] == 200:
            reader = csv.DictReader(io.StringIO(raw.decode()))
            rows = list(reader)
            if not reader.fieldnames or "ticker" not in reader.fieldnames:
                raise ValueError("The documented sample did not return the provider's CSV format")
            dates = sorted(row["date"] for row in rows if row.get("date"))
            window_rows = [row for row in rows if from_date <= row.get("date", "") <= entry_date]
            extra = {"columns": reader.fieldnames, "rowCount": len(rows),
                     "decisionOrEntryRows": len(window_rows),
                     "firstDatedRow": dates[0] if dates else None, "lastDatedRow": dates[-1] if dates else None}
            if name == "aapl-ticker-example":
                matches = {(row["permaticker"], row["cusips"]) for row in rows if row["ticker"] == "AAPL"}
                if matches != {("199059", "037833100")}:
                    raise ValueError("Apple's provider security key fails the sample identity control")
                extra["appleSecurityIdentityMatched"] = True
        else:
            response = json.loads(raw)
            extra = {"providerError": response["error"]}
        results[name] = {**receipt, "object": obj, **extra}
    if set(results) != {"aapl-actions-example", "aapl-split-window", "aapl-stocks-example",
                        "aapl-stock-decision-window", "aapl-ticker-example", "tif-actions-window",
                        "cxo-actions-window", "sivb-actions-window"}:
        raise ValueError("The public probe inventory is incomplete")
    return results


def tiffany_terms(folder):
    data = {}
    public = {}
    text = runpy.run_path(PROSE)["visible_blocks"]
    for key, pin, raw, obj in sources(folder, "settlement-sources.json"):
        data[key] = " ".join(text(raw))
        public[key] = {**pin, "object": obj}
    if set(data) != {"tiffany-agreement", "tiffany-nyse-removal"}:
        raise ValueError("The Tiffany settlement review needs both original source records")
    checks = {
        "tiffany-agreement": [
            r"\$131\.50",
            r"within five \(5\) Business Days of the Closing Date",
            r"cause the Paying Agent to mail or otherwise provide each holder of record",
            r"pay and deliver.{0,80}as promptly as practicable",
        ],
        "tiffany-nyse-removal": [r"USD 131\.50 in cash", r"suspended from trading on January 7, 2021",
                                r"opening of business on January 18, 2021"],
    }
    for key, patterns in checks.items():
        if not all(re.search(pattern, data[key], re.I) for pattern in patterns):
            raise ValueError(f"Cannot confirm the documented legal terms for {key}")
    return {"entitlementUsdPerEligibleShare": 131.50, "legalEffectiveDate": "2021-01-07",
            "tradingSuspendedOn": "2021-01-07", "exchangeStatedRemovalDate": "2021-01-18",
            "commonShareholderReceipt": None,
            "agreementFinding": "The five-business-day clause covers delivery of exchange instructions to record holders. Common-share payment follows surrender as promptly as practicable.",
            "relatedClearingRecord": {"source": "https://infomemo.theocc.com/infomemos?number=48128",
                                      "scope": "Cash settlement and expiration of listed option contracts"},
            "sources": public}


def score_details(pilot, plan, manifest):
    supplement_bytes = (pilot / "corporate-action-supplement-receipt.json").read_bytes()
    supplement = json.loads(supplement_bytes)
    scores = supplement["archives"]["score"]
    score_data = gzip.decompress(verified(STORE / scores["objectSha256"], scores["objectSha256"]))
    if digest(score_data) != scores["rawSha256"]:
        raise ValueError("Original pilot score object changed")
    score = json.loads(score_data)
    if score["decisionManifestSha256"] != supplement["decisionManifestSha256"]:
        raise ValueError("Outcome score and decision manifest do not match")
    faces = {r["securityId"]: r for r in map(json.loads, verified(pilot / "decision-v2/decisions.jsonl",
                                                                manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    returns = {r["securityId"]: r for r in score["rows"]}
    if len(faces) != 505 or len(returns) != len(faces) or set(faces) != set(returns):
        raise ValueError("The source qualification requires the full original holdings denominator")
    portfolios = json.loads(verified(pilot / "decision-v2/portfolios.json", manifest["artifacts"]["portfolios.json"]))
    if set(portfolios) != set(score["strategies"]):
        raise ValueError("The outcome score lacks a frozen strategy")
    for key, portfolio in portfolios.items():
        if portfolio["intended"] != score["strategies"][key]["intended"]:
            raise ValueError(f"The scored weights changed for {key}")
    cases = []
    for item in plan["cases"]:
        cases.append({**item, "reference": [
            {"securityId": sid, "issuerId": faces[sid]["issuerId"], "formationTicker": faces[sid]["ticker"],
             "decisionClose": faces[sid]["decisionPrice"], "executionClose": returns[sid]["executionClose"],
             "executionWealthStatus": returns[sid]["fromExecution"]["status"],
             "reason": returns[sid]["reason"] or faces[sid].get("reason")} for sid in item["securityIds"]
        ]})
    return score, faces, returns, portfolios, cases, digest(supplement_bytes)


def shape(returns, portfolios, score, margin):
    first = datetime.fromisoformat(score["scheduledEntryAt"].replace("Z", "+00:00"))
    final = datetime.fromisoformat(score["portfolioExitAt"].replace("Z", "+00:00"))
    horizon = (final - first).total_seconds() / (365.2425 * 86400)
    if not 4.9 < horizon < 5.1 or not 0 < margin < 1.0:
        raise ValueError("Unexpected pilot horizon or decision margin")
    groups = {}
    union = set()
    for name, portfolio in portfolios.items():
        intended = portfolio["intended"]
        members = {p["securityId"] for p in intended}
        unresolved = [sid for sid in members if returns[sid]["fromExecution"]["status"] == "unresolved"]
        terminal_only = sum(returns[sid]["terminalClassCorroborated"] for sid in unresolved)
        strategy_score = score["strategies"][name]
        bounds = strategy_score["documentedNetGrowthBounds"]
        width = (100 * (bounds["upperNetGrowth"] ** (1 / horizon) - bounds["lowerNetGrowth"] ** (1 / horizon))
                 if bounds is not None else None)
        groups[name] = {"selectedSecurities": len(intended), "selectedUnresolved": len(unresolved),
                        "unresolvedWithCorroboratedTerminalClass": terminal_only,
                        "unresolvedWithoutCorroboratedTerminalClass": len(unresolved) - terminal_only,
                        "unresolvedWeight": strategy_score["unresolvedWeight"],
                        "documentedAnnualizedRecoveryWidthPctPoints": width,
                        "narrowEnoughToExpand": width is not None and width < margin}
        if name != "eligible-equal-weight":
            union.update(members)
    payoff_pending = {sid for sid in union if returns[sid]["fromExecution"]["status"] == "unresolved"}
    return groups, sorted(union), sorted(payoff_pending)


def run(args):
    plan_bytes = (PILOT / "market-source-registration.json").read_bytes()
    plan = json.loads(plan_bytes)
    official_manifest = (PILOT / "decision-v2/manifest.json").read_bytes()
    manifest = json.loads(official_manifest)
    setup = json.loads(verified(PILOT / "policy.json", manifest["policySha256"]))
    score, faces, returns, portfolios, cases, supplement_sha = score_details(PILOT, plan, manifest)
    if score["decisionManifestSha256"] != digest(official_manifest):
        raise ValueError("The provider request must reuse the frozen decision manifest")
    margin = setup["wealth"]["materialDifferenceAnnualizedPctPoints"]
    counts, selected, pending = shape(returns, portfolios, score, margin)
    first, entry_day, forecast_end, wealth_end = (score[key][:10] for key in
                                                ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    request = {"schemaVersion": 1, "decisionManifestSha256": digest(official_manifest), "researchScope": "June 2020 SPY development pilot",
               "formation": first, "tradeEntry": entry_day, "forecastExit": forecast_end, "portfolioExit": wealth_end,
               "holdings": [{"securityId": sid, "issuerId": row["issuerId"], "formationTicker": row["ticker"],
                             "formationName": row["name"], "originalIssue": row.get("reason"),
                             "need": "qualify-frozen-selected-path" if sid in pending else "inventory-original-holding"}
                            for sid, row in faces.items()],
               "qualifyingCases": cases, "marketRequirements": plan["marketRequirements"],
               "frozenPortfolios": {name: portfolio["intended"] for name, portfolio in portfolios.items()}}
    request_raw = (json.dumps(request, separators=(",", ":")) + "\n").encode()
    compressed = archive(gzip.compress(request_raw, mtime=0))
    public_cases = [{**case, "reference": [
        {"securityId": row["securityId"], "issuerId": row["issuerId"], "formationTicker": row["formationTicker"],
         "decisionCloseVerified": row["decisionClose"] is not None, "executionCloseVerified": row["executionClose"] is not None,
         "executionWealthStatus": row["executionWealthStatus"], "reason": row["reason"]}
        for row in case["reference"]
    ]} for case in cases]
    receipt = {"schemaVersion": 1, "registrationSha256": digest(plan_bytes), "supplementReceiptSha256": supplement_sha,
               "decisionManifestSha256": digest(official_manifest), "pilotCoverage": score["coverage"],
               "sourceCodeSha256": {path.name: digest(path.read_bytes()) for path in (Path(__file__), PROSE)},
               "materialAnnualizedDifferencePctPoints": margin, "rankedStrategies": counts,
               "uniqueRankedSelections": len(selected), "uniqueUnresolvedRankedSelections": len(pending),
               "qualificationCases": public_cases,
               "publicSharadarProbes": sharadar_results(args.sources, first, entry_day),
               "tiffanyCommonShareSettlement": tiffany_terms(args.sources),
               "deliveryRequest": {**compressed, "rawSha256": digest(request_raw)},
               "historicalWealthGate": "development-pilot-only",
               "providerQualification": "awaiting-authorized-delivery-and-terms",
               "decision": plan["decisionRule"]}
    with args.request.open("xb") as target:
        target.write(request_raw)
    with args.receipt.open("x") as target:
        json.dump(receipt, target, indent=2)
        target.write("\n")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("sources", type=Path)
    cli.add_argument("request", type=Path)
    cli.add_argument("receipt", type=Path)
    args = cli.parse_args()
    if args.request.exists() or args.receipt.exists():
        cli.error("Use new paths for the delivery request and receipt")
    run(args)
