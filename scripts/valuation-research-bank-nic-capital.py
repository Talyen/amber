"""Reconcile 2025 FR Y-9C archive rows for the frozen bank outcomes."""

import argparse
from collections import Counter
import csv
from datetime import date, datetime
import gzip
from io import StringIO
import json
from pathlib import Path
import re
import runpy


SUPPLEMENT = runpy.run_path(str(Path(__file__).with_name("valuation-research-bank-parent-capital-supplement.py")))
SOURCE, STRESS, PARENT = (SUPPLEMENT[key] for key in ("SOURCE", "STRESS", "PARENT"))
ANNUAL_SUPPLEMENT = "bank-parent-capital-supplement-receipt"
PERIODS = ("2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31")
DOWNLOAD = "https://www.ffiec.gov/npw/FinancialReport/ReturnBHCFZipFiles?zipfilename="
BALANCES = {
    "BHCK2170": "totalAssetsUsdThousands",
    "BHCKB528": "loansBeforeAllowanceUsdThousands",
    "BHCK3123": "allowanceUsdThousands",
    "BHCK5369": "separatelyReportedLoansHeldForSaleUsdThousands",
}


def report_rows(raw, period):
    # The NIC export permits punctuation in entity names and uses caret separators.
    try:
        contents = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        contents = raw.decode("cp1252")
    reader = csv.DictReader(StringIO(contents, newline=""), delimiter="^", quoting=csv.QUOTE_NONE)
    if not reader.fieldnames or len(reader.fieldnames) != len(set(reader.fieldnames)):
        raise ValueError("Missing or ambiguous NIC report headers")
    rows = {}
    for row in reader:
        rssd = row["RSSD9001"]
        if (not rssd.isdecimal() or rssd in rows or row["RSSD9999"] != period.replace("-", "")
                or None in row or None in row.values()):
            raise ValueError(f"Invalid NIC report row for {period}: {rssd}")
        rows[rssd] = row
    if not rows:
        raise ValueError(f"No NIC reports for {period}")
    return rows


def time(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def key(row):
    return row["decisionAt"], row["cik"], row["rssd"], row["sleeve"], row["period"]


def bank_endpoints(load, periods=None):
    for cohort, capital, stress in (
        ("original", STRESS.CAPITAL, "bank-parent-stress-receipt"),
        ("recovered", STRESS.RECOVERED_CAPITAL, SUPPLEMENT["RECOVERED_STRESS"]),
    ):
        capital_rows, capital_digest = load(capital)
        stress_rows, _ = load(stress)
        if stress_rows["dependencySha256"][capital] != capital_digest:
            raise ValueError(f"Capital and stress inputs disagree for the {cohort} cohort")
        stress_by_key = {key(row): row for row in json.loads(SOURCE.archived(stress_rows["detail"]))}
        for row in json.loads(SOURCE.archived(capital_rows["detail"])):
            if periods is None or row["period"] in periods:
                base = stress_by_key[key(row)]
                if row["originalSec"]["filing"] != base["filing"] or row["ticker"] != base["ticker"]:
                    raise ValueError("Capital and loan evidence use different original filings")
                yield cohort, base, row["originalSec"], base["loans"], row["frY9cArchive"]
    filing_scope, _ = load(SUPPLEMENT["FILING_SCOPE_PARENT"])
    for row in json.loads(SOURCE.archived(filing_scope["detail"])):
        if periods is None or row["period"] in periods:
            yield "filing-scope", row, row["originalSecCapital"], row["originalSecLoans"], row["frY9cArchive"]


def replay(source_directory=None, source_receipt=None, downloaded_on=None):
    dependencies, sources, reports, results, counts = {}, {}, {}, [], Counter()
    if source_receipt is not None:
        downloaded_on = date.fromisoformat(source_receipt["downloadedOn"])
    if downloaded_on is None or downloaded_on <= date.fromisoformat(PERIODS[-1]):
        raise ValueError("The retrospective archive needs an observed download date")

    def load(name):
        receipt, dependencies[name] = SOURCE.receipt(name)
        return receipt, dependencies[name]

    supplement, _ = load(ANNUAL_SUPPLEMENT)
    followups = {key(row): row for row in json.loads(SOURCE.archived(supplement["detail"]))}
    for period in PERIODS:
        filename = "BHCF" + period.replace("-", "")
        url = DOWNLOAD + filename + ".ZIP"
        if source_receipt is None:
            body = (source_directory / (filename + ".txt")).read_bytes()
            archive = PARENT.REGULATORY.preserve(gzip.compress(body, mtime=0))
        else:
            archive = source_receipt["sources"][period]["archive"]
            body = SOURCE.archived(archive)
        reports[period] = report_rows(body, period)
        sources[period] = {"url": url, "archive": archive, "textSha256": SOURCE.digest(body),
                           "textBytes": len(body), "numberOfReports": len(reports[period])}
        if source_receipt is not None and source_receipt["sources"][period] != sources[period]:
            raise ValueError(f"The NIC archive metadata differ for {period}")

    seen = set()
    for cohort, endpoint, original, loans, _ in bank_endpoints(load, PERIODS):
        decision, cik, rssd, sleeve, period = key(endpoint)
        filing = endpoint["filing"]
        if (key(endpoint) in seen or sleeve != "target" or endpoint["regime"] != PARENT.CET1
                or filing["periodEnd"] != period or not decision[:10] < period <= filing["filed"]
                or time(decision) >= time(filing["acceptedAt"])):
            raise ValueError("A 2025 NIC report did not match a unique frozen CET1 target")
        seen.add(key(endpoint))
        followup = followups.get(key(endpoint))
        prior_sensitivity = endpoint["sensitivity"]
        if followup and followup["originalParentCapital"] is not None:
            if followup["originalFiling"] != filing:
                raise ValueError("The Glacier annual supplement uses a different filing")
            original, prior_sensitivity = followup["originalParentCapital"], followup["sensitivity"]

        row = reports[period][rssd]
        capital = PARENT.historical_capital(row, rssd, period)
        balances = {name: int(row[mnemonic]) if re.fullmatch(r"-?\d+", row[mnemonic]) else None
                    for mnemonic, name in BALANCES.items()}
        differences = {name: value - loans[name] for name, value in balances.items()
                       if value is not None and loans.get(name) is not None and value != loans[name]}
        if any(not balances[name] or balances[name] < 0
               for name in ("loansBeforeAllowanceUsdThousands", "totalAssetsUsdThousands")):
            raise ValueError(f"NIC consolidated balances are missing for {rssd} {period}")
        capital_differences = PARENT.compare(capital, original) if original["ratioPct"] is not None else None
        sensitivity = STRESS.sensitivities({**capital, "riskWeightedAssetsIntervalUsdThousands": None},
                                          endpoint["regime"], balances["loansBeforeAllowanceUsdThousands"])
        recovered_ratio = followup is not None and original["ratioPct"] is None
        counts["nicTargetRowsReconciled"] += 1
        counts["consolidatedRatiosRecovered"] += recovered_ratio
        counts["capitalDiffersFromOriginal"] += bool(capital_differences)
        counts["samePortfolioLoanBalanceAsOriginal"] += (
            balances["loansBeforeAllowanceUsdThousands"] == loans["loansBeforeAllowanceUsdThousands"])
        counts["targetSensitivitiesAddedOnArchiveBasis"] += "scenarios" not in prior_sensitivity
        results.append({"cohort": cohort, "decisionAt": decision, "cik": cik, "rssd": rssd, "period": period,
                        "ticker": endpoint["ticker"], "secTargetFiling": filing,
                        "archivedCapital": capital, "originalSecCapital": original,
                        "originalSecSensitivity": prior_sensitivity,
                        "coveredPreviouslyMissingParentRatio": recovered_ratio,
                        "differenceFromOriginalSecCapital": capital_differences,
                        "archivedBalanceFields": BALANCES, "archivedBalances": balances,
                        "archiveMinusOriginalSecBalancesUsdThousands": differences,
                        "archiveSensitivity": sensitivity})

    counts["totalEndpointsAcrossCohorts"] = supplement["counts"]["totalEndpointsAcrossCohorts"]
    counts["totalEndpointsWithOriginalParentRatios"] = supplement["counts"]["totalEndpointsWithOriginalParentRatios"]
    counts["totalEndpointsWithParentRatiosFromFilingOrArchive"] = (
        supplement["counts"]["totalEndpointsWithParentRatiosFromFilingOrArchive"] + counts["consolidatedRatiosRecovered"])
    if (counts["totalEndpointsWithParentRatiosFromFilingOrArchive"] != counts["totalEndpointsAcrossCohorts"]
            or not set(followups) <= seen):
        raise ValueError("Official NIC coverage did not reconcile the remaining parent capital targets")
    return {"schemaVersion": 1, "mode": "bank-2025-nic-consolidated-capital-outcomes",
            "downloadedOn": downloaded_on.isoformat(), "originalArchivePublicationVerified": False,
            "dependencySha256": dependencies, "sources": sources, "counts": dict(counts),
            "policy": "Use the currently published FFIEC NIC archives only as retrospective outcome evidence. "
                      "Compute same-report CET1 sensitivities against consolidated loans held for investment. "
                      "Retain differences from the original SEC capital, balance and sensitivity evidence. "
                      "No as-filed publication date is assigned to the bulk archive.",
            "detail": SOURCE.store(results)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--source-directory", type=Path, help="Directory containing the NIC quarterly TXT downloads")
    mode.add_argument("--source-receipt", type=Path, help="Receipt with pinned quarterly NIC objects")
    parser.add_argument("--downloaded-on", type=date.fromisoformat, help="Date the NIC files were downloaded")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    source = json.loads(args.source_receipt.read_bytes()) if args.source_receipt else None
    result = replay(args.source_directory, source, args.downloaded_on)
    with args.output.open("x") as handle:
        handle.write(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
