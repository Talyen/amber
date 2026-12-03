"""Audit a normalized market-data delivery against the frozen June 2020 pilot."""

import argparse
from datetime import date, datetime
from decimal import Decimal
import gzip
import json
from math import isfinite
from pathlib import Path
import re
import runpy
import subprocess
from tempfile import TemporaryDirectory


PILOT = Path("research/valuation/pilots/spy-2020q2")
STORE = Path(".valuation-backtest/snapshots/objects")
SHARED = runpy.run_path(str(Path(__file__).with_name("valuation-research-pilot-actions.py")))
checked, checksum = SHARED["checked"], SHARED["checksum"]
REFERENCE = "alphabet-classes-wealth-receipt.json"
REQUIRED_RIGHTS = {"privateResearch", "rawRetentionAndReaudit", "publishDerivedResults"}
CLOCKS = ("fromDecision", "fromExecution")


def local_file(directory, record):
    name, digest = record["file"], record["sha256"]
    if not name or Path(name).name != name or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("Expected a local delivery filename and SHA-256")
    data = checked(directory / name, digest)
    if not data:
        raise ValueError(f"Empty delivery file: {name}")
    return data


def reference_inputs():
    manifest = (PILOT / "decision-v2/manifest.json").read_bytes()
    qualified = (PILOT / "market-source-registration.json").read_bytes()
    receipt = (PILOT / REFERENCE).read_bytes()
    frozen = json.loads(manifest)
    base = json.loads(receipt)
    if base["decisionManifestSha256"] != checksum(manifest):
        raise ValueError("The market reference belongs to a different decision roster")
    payload = base["archives"]["evidence"]
    raw = gzip.decompress(checked(STORE / payload["objectSha256"], payload["objectSha256"]))
    if checksum(raw) != payload["rawSha256"]:
        raise ValueError("The market reference evidence hash has changed")
    decision_rows = checked(PILOT / "decision-v2/decisions.jsonl", frozen["artifacts"]["decisions.jsonl"])
    faces = {item["securityId"]: item for item in map(json.loads, decision_rows.splitlines())}
    rules = json.loads(checked(PILOT / "policy.json", frozen["policySha256"]))
    return (checksum(manifest), checksum(qualified), checksum(receipt), faces, json.loads(qualified),
            raw, rules["wealth"]["materialDifferenceAnnualizedPctPoints"])


def reviewed_rights(directory, review):
    if review is None:
        return False, None
    document = review["document"]
    local_file(directory, document)
    reviewed_on = date.fromisoformat(review["reviewedOn"]).isoformat()
    if not review["reviewedBy"].strip() or not review["reference"].strip():
        raise ValueError("The market-data rights review lacks a dated reviewer and a terms reference")
    scopes = review["scopes"]
    if scopes.keys() != REQUIRED_RIGHTS or any(type(answer) is not bool for answer in scopes.values()):
        raise ValueError("Review the specified private, retention and publication rights explicitly")
    return all(scopes.values()), {"documentSha256": document["sha256"], "reviewedOn": reviewed_on,
                                 "reference": review["reference"], "scopes": scopes}


def custody_records(directory, records):
    confirmed = set()
    for item in records:
        local_file(directory, item["record"])
        security = item["securityId"]
        day = date.fromisoformat(item["creditedOn"]).isoformat()
        dollars = Decimal(item["dollarsPerOldShare"])
        if (item["basis"] != "beneficial-account-cash-available" or not item["reviewedBy"].strip()
                or not item["reference"].strip() or not dollars.is_finite() or dollars <= 0
                or (security, day, dollars) in confirmed):
            raise ValueError("Invalid or duplicate beneficial shareholder credit evidence")
        confirmed.add((security, day, dollars))
    return confirmed


def bound_tuple(row):
    bound = row["documentedBounds"]
    return row["securityId"], Decimal(str(bound["lowerNetGrowth"])), Decimal(str(bound["upperNetGrowth"])), bound["source"]


def unsupported_bounds(directory, rows, original, reviews):
    baseline = {bound_tuple(row) for row in original.values() if row.get("documentedBounds")}
    claimed = {bound_tuple(row) for row in rows.values() if row.get("documentedBounds")}
    verified = set()
    for review in reviews:
        local_file(directory, review["record"])
        claim = bound_tuple(review)
        if claim in verified or not review["reviewedBy"].strip() or not review["reference"].strip() or claim not in claimed:
            raise ValueError("A reviewed recovery interval is absent from the delivery or lacks an evidence reference")
        verified.add(claim)
    return sorted({security for security, *_ in claimed - baseline - verified})


def settled_cash(rows, credits):
    claimed = set()
    for row in rows.values():
        for clock in CLOCKS:
            for action in row.get(clock, {}).get("actions", []):
                cash = action.get("cash")
                if action["type"] == "exit" and cash and cash.get("receivedDate") and cash["dollarsPerOld"] > 0:
                    claimed.add((action["securityId"], cash["receivedDate"], Decimal(str(cash["dollarsPerOld"]))))
    if not credits <= claimed:
        raise ValueError("The delivery names shareholder credits absent from its outcome evidence")
    return claimed - credits


def verify_calendar(candidate, reference):
    def times(schedule):
        return {session["date"]: datetime.fromisoformat(session["closeAt"].replace("Z", "+00:00"))
                for session in schedule["sessions"]}

    first, second = candidate["exchangeSchedule"], reference["exchangeSchedule"]
    if ((first["from"], first["through"], times(first)) != (second["from"], second["through"], times(second))
            or len(first["sessions"]) != len(second["sessions"])):
        raise ValueError("The delivery uses a different registered exchange calendar")


def quote_basis_issues(rows):
    invalid = set()
    for sid, row in rows.items():
        for clock in CLOCKS:
            path = row.get(clock, {})
            quotes = [*path.get("endQuotes", {}).values(),
                      *(action["reinvestAt"] for action in path.get("actions", []) if action["type"] == "dividend")]
            if entry := path.get("entry"):
                quotes.append(entry)
            for quote in quotes:
                if quote is None:
                    continue
                volume = quote.get("volume")
                if (quote.get("priceBasis") != "official-regular-session-close" or isinstance(volume, bool)
                        or not isinstance(volume, (int, float)) or not isfinite(volume) or volume <= 0):
                    invalid.add(sid)
    return sorted(invalid)


def benchmark_reconciles(candidate, reference, score):
    def levels(evidence):
        result = {}
        for mark in evidence["cashReinvestmentBenchmark"]["levels"]:
            day, close = mark["session"], mark["close"]
            if (day in result or isinstance(close, bool) or not isinstance(close, (int, float))
                    or not isfinite(close) or close <= 0):
                return {}
            result[day] = close
        return result

    quote_days = [score[k][:10] for k in ("scheduledEntryAt", "forecastExitAt", "portfolioExitAt")]
    new, old = levels(candidate), levels(reference)
    if (new.keys() != old.keys() or any(day not in new for day in quote_days)):
        return False
    start, *ends = quote_days
    tolerance = 0.00001
    # Cash can be reinvested at any session. Equal terminal growth alone does
    # not establish the benchmark level at the next close after a cash credit.
    if any(abs(new[day] / new[start] - old[day] / old[start]) > tolerance for day in old):
        return False
    execution_growth = new[ends[-1]] / new[start]
    return all(strategy["benchmarkGrowth"] is not None
               and abs(strategy["benchmarkGrowth"] - execution_growth) <= tolerance
               for strategy in score["strategies"].values())


def economics(obj, *, untimed_cash=False):
    if isinstance(obj, list):
        return [economics(item, untimed_cash=untimed_cash) for item in obj]
    if isinstance(obj, dict):
        excluded = {"source", "priceBasis", "volume"}
        if untimed_cash:
            excluded.update(("receivedDate", "benchmarkAtReceipt"))
        return {key: economics(val, untimed_cash=untimed_cash) for key, val in obj.items() if key not in excluded}
    return obj


def case_review(case, rows, reference_rows, report, identities, unsupported, rehearsal):
    members = []
    case_ids = set(case["securityIds"])
    for sid in case["securityIds"]:
        row = rows[sid]
        original = reference_rows[sid]
        growth = report[sid]
        issues = []
        if not all(growth[clock]["status"] == "observed" for clock in CLOCKS):
            issues.append("unresolved-outcome")
        if not rehearsal and sid not in identities:
            issues.append("missing-dated-provider-security-class")
        cash_merger = case["key"] == "cash-merger"
        for clock in CLOCKS:
            actual_path, reference_path = row.get(clock, {}), original[clock]
            for field in ("entry", "endQuotes", "actions"):
                if economics(actual_path.get(field), untimed_cash=cash_merger) != economics(
                        reference_path[field], untimed_cash=cash_merger):
                    issues.append(f"{clock}-{field}-differs-from-reference")
        for clock in CLOCKS:
            if any((cash := action.get("cash")) and cash.get("receivedDate") and (
                    action["securityId"], cash["receivedDate"], Decimal(str(cash["dollarsPerOld"])))
                    in unsupported for action in row.get(clock, {}).get("actions", [])):
                issues.append("cash-credit-without-beneficial-account-evidence")
        members.append({"securityId": sid, "issues": sorted(set(issues))})
    if case["key"] == "distinct-classes" and not rehearsal and case_ids <= identities.keys():
        if len({identities[sid] for sid in case_ids}) != len(case_ids):
            raise ValueError("The source collapsed distinct Alphabet share classes")
    return {"key": case["key"], "reconstructed": all(not item["issues"] for item in members), "securities": members}


def provider_identities(directory, review, faces, first):
    identities = {}
    for row in review:
        sid, issuer = row["securityId"], row["issuerCik"]
        identity = row["permanentSecurityId"]
        start = date.fromisoformat(row["firstValidOn"]).isoformat()
        end = date.fromisoformat(row["lastValidOn"]).isoformat() if row.get("lastValidOn") else None
        local_file(directory, row["record"])
        if (sid not in faces or sid in identities or faces[sid]["issuerId"] != issuer or not issuer
                or not identity.strip() or not start <= first or end and end < first):
            raise ValueError("Provider security identifier is not unique, dated and joined to the frozen issuer")
        identities[sid] = identity
    if len(set(identities.values())) != len(identities):
        raise ValueError("The source maps multiple frozen shares to one permanent security ID")
    return identities


def score(raw):
    with TemporaryDirectory(prefix="amber-market-delivery-") as directory:
        path = Path(directory) / "outcomes.json"
        path.write_bytes(raw)
        script = """
          import { scoreFrozenPilot } from "./scripts/valuation-research-outcomes.ts";
          const [pilot, evidence] = process.argv.slice(1);
          process.stdout.write(JSON.stringify(scoreFrozenPilot(pilot + "/decision-v2",
            pilot + "/registration.json", pilot + "/policy.json", evidence)));
        """
        return json.loads(subprocess.check_output(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "--experimental-strip-types", "--input-type=module", "-e", script, str(PILOT), str(path)]))


def audit(delivery=None):
    manifest_sha, registered_sha, reference_sha, faces, registration, reference, margin = reference_inputs()
    rehearsal = delivery is None
    package = None
    licensed, rights, credits, identities = False, None, set(), {}
    source_digests = []
    if rehearsal:
        raw = reference
    else:
        manifest_bytes = delivery.read_bytes()
        package = json.loads(manifest_bytes)
        provider = package["provider"]
        date.fromisoformat(provider["vintage"])
        if (package["schemaVersion"] != 1 or package["decisionManifestSha256"] != manifest_sha
                or package["priceBasis"] != "nominal-closes-with-itemized-corporate-actions"
                or not provider["name"].strip() or not provider["product"].strip()):
            raise ValueError("The delivery lacks the decision hash, documented price basis, or provider vintage")
        raw = local_file(delivery.parent, package["outcomeEvidence"])
        for source in package["sourceFiles"]:
            local_file(delivery.parent, source)
            source_digests.append(source["sha256"])
        if not source_digests or len(source_digests) != len(set(source_digests)):
            raise ValueError("Pin the underlying vendor evidence")
        licensed, rights = reviewed_rights(delivery.parent, package.get("rightsReview"))
        credits = custody_records(delivery.parent, package.get("cashCredits", []))

    original, candidate = json.loads(reference), json.loads(raw)
    verify_calendar(candidate, original)
    rows = {row["securityId"]: row for row in candidate["rows"]}
    if (len(rows) != len(candidate["rows"]) or rows.keys() != faces.keys()
            or candidate["decisionManifestSha256"] != manifest_sha):
        raise ValueError("The delivery must account for all original holdings exactly once")
    unsupported = settled_cash(rows, credits) if not rehearsal else set()
    current = score(raw)
    if package is not None:
        identities = provider_identities(delivery.parent, package.get("formationClassMap", []), faces,
                                        current["decisionAt"][:10])
    original_rows = {item["securityId"]: item for item in original["rows"]}
    new_bounds = unsupported_bounds(delivery.parent, rows, original_rows, package.get("recoveryBoundReviews", [])) if package else []
    quote_issues = quote_basis_issues(rows) if package else []
    benchmark_verified = benchmark_reconciles(candidate, original, current)
    result_rows = {item["securityId"]: item for item in current["rows"]}
    cases = [case_review(case, rows, original_rows, result_rows, identities, unsupported, rehearsal)
             for case in registration["cases"]]
    entered, exited = (datetime.fromisoformat(current[key].replace("Z", "+00:00"))
                       for key in ("scheduledEntryAt", "portfolioExitAt"))
    years = (exited - entered).total_seconds() / (365.2425 * 86400)
    portfolios = {}
    for name, strategy in current["strategies"].items():
        bounds = strategy["documentedNetGrowthBounds"]
        width = (100 * (bounds["upperNetGrowth"] ** (1 / years) - bounds["lowerNetGrowth"] ** (1 / years))
                 if bounds is not None else None)
        portfolios[name] = {"positions": len(strategy["intended"]), "unresolvedWeight": strategy["unresolvedWeight"],
                            "documentedAnnualizedWidthPctPoints": width, "withinMateriality": width is not None and width < margin}
    passed = (all(case["reconstructed"] for case in cases) and all(row["withinMateriality"] for row in portfolios.values())
             and not unsupported and not new_bounds and not quote_issues and benchmark_verified)
    return {"schemaVersion": 1, "mode": "public-reference-rehearsal" if rehearsal else "private-delivery-review",
            "decisionManifestSha256": manifest_sha, "qualificationRegistrationSha256": registered_sha,
            "publicReferenceReceiptSha256": reference_sha, "outcomeEvidenceSha256": checksum(raw),
            "sourceCodeSha256": checksum(Path(__file__).read_bytes()),
            "provider": package["provider"] if package else None,
            "deliveryManifestSha256": checksum(manifest_bytes) if package else None,
            "deliverySourceSha256": sorted(source_digests),
            "reviewedRights": rights, "cases": cases, "portfolios": portfolios,
            "materialAnnualizedDifferencePctPoints": margin, "coverage": current["coverage"],
            "unsubstantiatedBeneficialCashCredits": [{"securityId": sid, "creditedOn": day, "dollarsPerOldShare": str(amount)}
                                                    for sid, day, amount in sorted(unsupported)],
            "unsubstantiatedRecoveryBounds": new_bounds,
            "securitiesWithoutVerifiedPriceBasis": quote_issues,
            "portfolioBenchmarkReconciled": benchmark_verified,
            "allRegisteredMarketChecksPassed": passed,
            "qualifiedForHistoricalExpansion": not rehearsal and licensed and passed}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--rehearse", action="store_true", help="Replay the archived public evidence without qualifying a provider")
    mode.add_argument("--delivery", type=Path, help="A private review manifest with the normalized outcome evidence")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = audit(args.delivery)
    with args.output.open("x") as handle:
        handle.write(json.dumps(result, indent=2) + "\n")
