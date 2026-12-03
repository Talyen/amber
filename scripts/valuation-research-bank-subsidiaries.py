"""Reconcile KRE holding-company identities to quarterly FDIC bank reports."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import gzip
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
from urllib.parse import urlencode
from urllib.request import Request, urlopen

RESEARCH = Path("research/valuation")
BANK = runpy.run_path(Path(__file__).with_name("valuation-research-bank-regulatory.py"))
ARCHIVE, preserve = BANK["ARCHIVE"], BANK["preserve"]
ENDPOINT = "https://api.fdic.gov/banks/financials"
FIELDS = "CERT,NAME,RSSDID,RSSDHCR,REPDTE,ASSET,BKCLASS"
LIMIT = 500
ORIGINALS = {
    "identities": "bank-identity-receipt.json",
    "formation": "bank-fundamentals-freeze.json",
    "outcomes": "bank-capital-observed.json",
    "originalOutcomes": "bank-fundamentals-observed.json",
    "capitalFormation": "bank-capital-freeze.json",
}
SCOPE_CHECKS = {
    "keycorp-first-niagara.htm": {
        "source": "https://www.sec.gov/Archives/edgar/data/91576/000009157617000010/ex991fnfgq263016.htm",
        "holdingCompanyRssd": "1068025",
        "bankRssd": "517900",
        "firstPeriod": "2016-09-30",
        "secondPeriod": "2016-12-31",
        "patterns": ["KeyCorp acquired all of the outstanding common shares of the Company",
                     r"On October 7, 2016, First Niagara Bank, N\.A\. merged with and into KeyBank"],
    },
    "umb-heartland.htm": {
        "source": "https://www.sec.gov/Archives/edgar/data/101382/000119312525018885/d827883d8k.htm",
        "holdingCompanyRssd": "1049828",
        "bankRssd": "936855",
        "firstPeriod": "2024-12-31",
        "secondPeriod": "2025-03-31",
        "patterns": ["completion on January 31, 2025",
                     r"HTLF Bank, merged with and into UMB’s wholly owned banking subsidiary, UMB Bank",
                     "UMB Bank, National Association continuing as the surviving bank"],
    },
}
CBTX_CIK = "0001473844"
CBTX_PARENT = "3594872"
CBTX_TOP_HOLDER = "3594890"
CBTX_BANK = 774262
CBTX_PERIODS = ("2020-03-31", "2020-06-30")
CBTX_FILTER = f"REPDTE:(20200331 OR 20200630) AND RSSDID:{CBTX_BANK}"
CBTX_SOURCE = f"{ENDPOINT}?{urlencode({'filters': CBTX_FILTER, 'fields': FIELDS, 'limit': 20, 'format': 'json'})}"
BRIDGE_SOURCES = {
    "cbtx-formation-sdi.json": CBTX_SOURCE,
    "cbtx-2020q1.htm": "https://www.sec.gov/Archives/edgar/data/1473844/000155837020004698/cbtx-20200331x10q.htm",
    "cbtx-2020q2.htm": "https://www.sec.gov/Archives/edgar/data/1473844/000155837020008616/cbtx-20200630x10q.htm",
    "cbtx-2022-merger.htm": "https://www.sec.gov/Archives/edgar/data/1473844/000110465922104952/tm2227178d1_8k.htm",
}


def load_body(ref):
    body = (ARCHIVE / ref["sha256"]).read_bytes()
    if len(body) != ref["bytes"] or sha256(body).hexdigest() != ref["sha256"]:
        raise ValueError(f"Unverified archive object {ref['sha256']}")
    return body


def original_ledgers(pins):
    receipts = {}
    for label, filename in ORIGINALS.items():
        content = (RESEARCH / filename).read_bytes()
        if sha256(content).hexdigest() != pins[label]:
            raise ValueError(f"The original {label} has changed")
        receipts[label] = json.loads(content)
    if (receipts["formation"]["identityReceiptSha256"] != pins["identities"]
            or receipts["outcomes"]["originalOutcomeSha256"] != pins["originalOutcomes"]
            or receipts["outcomes"]["frozenCapitalSha256"] != pins["capitalFormation"]
            or receipts["originalOutcomes"]["freezeSha256"] != pins["formation"]
            or receipts["capitalFormation"]["originalFormationSha256"] != pins["formation"]):
        raise ValueError("The frozen bank records disagree on their research lineage")
    return {label: json.loads(gzip.decompress(load_body(receipts[label]["detail"])))
            for label in ("identities", "formation", "outcomes")}


def quarter_sessions(first, last):
    year, month = map(int, first[:7].split("-"))
    while True:
        day = 30 if month in (6, 9) else 31
        session = f"{year:04}-{month:02}-{day:02}"
        if not first <= session <= last:
            raise ValueError("The fiscal boundary is not a calendar quarter-end")
        yield session
        if session == last:
            break
        year, month = (year + 1, 3) if month == 12 else (year, month + 3)


def cohort_jobs(ledgers):
    identities = {x["decisionAt"]: x for x in ledgers["identities"]}
    outcomes = {x["decisionAt"]: x for x in ledgers["outcomes"]}
    requests = defaultdict(set)
    for formation in ledgers["formation"]:
        decision, start = formation["decisionAt"], formation["period"]
        identity = identities[decision]
        outcome = outcomes[decision]
        target = outcome["targetPeriod"]
        if identity["holdingsDate"] != start or target != f"{int(start[:4]) + 5}{start[4:]}":
            raise ValueError(f"Incorrect five-year fiscal periods for {decision}")
        archived = {str(x["key"]): x for x in identity["entries"]}
        parents = {}
        for position in formation["rows"]:
            row = archived[str(position["key"])]
            claim, quote = row["identity"], row["quote"]
            cik, rssd = position["cik"], position["rssd"]
            if (claim["status"], claim["idCiks"], claim["rssd"], quote["status"], quote["ticker"]) != (
                    "corroborated-sec-cik-to-consolidated-rssd", [cik], rssd, "dated-market-archive-close", position["ticker"]):
                raise ValueError(f"The frozen identity for {cik} does not reconcile")
            if cik in parents and parents[cik] != rssd:
                raise ValueError(f"Ambiguous holding-company identifier for {cik}")
            parents[cik] = rssd
        for period in quarter_sessions(start, target):
            requests[period].update(parents.values())
    return {period: sorted(parents, key=int) for period, parents in sorted(requests.items())}


def query(period, parents):
    filters = f"REPDTE:{period.replace('-', '')} AND RSSDHCR:({' OR '.join(parents)})"
    parameters = {"filters": filters, "fields": FIELDS, "sort_by": "CERT", "sort_order": "ASC", "limit": LIMIT,
                  "format": "json"}
    return filters, f"{ENDPOINT}?{urlencode(parameters)}"


def read_report(body, period, parents):
    response = json.loads(body)
    meta, data = response["meta"], response["data"]
    filters, _ = query(period, parents)
    if (meta["parameters"]["filters"], meta["parameters"]["fields"], meta["total"], response["totals"]["count"]) != (
            filters, FIELDS, len(data), len(data)) or len(data) >= LIMIT:
        raise ValueError(f"An incomplete or differently filtered FDIC response was provided for {period}")
    grouped = defaultdict(list)
    certificates, bank_ids = set(), set()
    date = period.replace("-", "")
    for result in data:
        row = result["data"]
        parent, own, cert = row["RSSDHCR"], row["RSSDID"], row["CERT"]
        if (row["REPDTE"] != date or row["ID"] != f"{cert}_{date}" or parent not in parents
                or not isinstance(own, int) or own <= 0 or not isinstance(cert, int) or cert <= 0
                or cert in certificates or own in bank_ids or not row["NAME"] or not row["BKCLASS"]
                or not isinstance(row["ASSET"], int) or row["ASSET"] <= 0):
            raise ValueError(f"An ambiguous FDIC bank record was found for {period}: {row}")
        certificates.add(cert)
        bank_ids.add(own)
        grouped[parent].append({"bankRssd": str(own), "fdicCertificate": cert, "filedName": row["NAME"],
                                "charterClass": row["BKCLASS"], "reportedAssetsThousandsUsd": row["ASSET"],
                                "sourceRecord": row["ID"]})
    return {parent: sorted(rows, key=lambda row: row["fdicCertificate"]) for parent, rows in grouped.items()}


def fetch_source(directory, filename, url):
    file = directory / filename
    if file.exists():
        return file.read_bytes()
    with urlopen(Request(url, headers={"User-Agent": "Amber valuation research contact@amberstocks.com"}), timeout=30) as response:
        return response.read()


def pin_source(filename, url, body):
    return {"file": filename, "source": url, "sha256": sha256(body).hexdigest(), "bytes": len(body)}


def capture(directory, registration):
    if registration.exists():
        raise ValueError(f"Registration already exists: {registration}")
    directory.mkdir(parents=True, exist_ok=True)
    original_hashes = {label: sha256((RESEARCH / f).read_bytes()).hexdigest() for label, f in ORIGINALS.items()}
    jobs = cohort_jobs(original_ledgers(original_hashes))

    def retrieve(job):
        period, parents = job
        filename = f"{period}-fdic-financials.json"
        _, url = query(period, parents)
        body = fetch_source(directory, filename, url)
        read_report(body, period, parents)
        (directory / filename).write_bytes(body)
        return period, pin_source(filename, url, body)

    with ThreadPoolExecutor(max_workers=4) as pool:
        reports = dict(pool.map(retrieve, jobs.items()))
    scope_sources = {}
    extras = {**{filename: spec["source"] for filename, spec in SCOPE_CHECKS.items()}, **BRIDGE_SOURCES}
    for filename, url in extras.items():
        body = fetch_source(directory, filename, url)
        (directory / filename).write_bytes(body)
        scope_sources[filename] = pin_source(filename, url, body)
    date = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    record = {"schemaVersion": 1, "registeredAt": date, "originals": original_hashes, "reports": reports,
              "scopeSources": scope_sources,
              "definitionSource": "https://www.fdic.gov/system/files/2024-06/historicalcommunitybankingreferencedata-notestousers.pdf"}
    with registration.open("x") as output:
        json.dump(record, output, indent=2)
        output.write("\n")


def complete(row):
    return row["book"] is not None and row["book"] > 0 and row["shares"] is not None and row["shares"] > 0 and row["earnings"] is not None


def relationships(start, end, rssd, reports):
    periods = list(quarter_sessions(start, end))
    members = [reports[period].get(rssd, []) for period in periods]
    bank_ids = [{bank["bankRssd"] for bank in group} for group in members]
    transition = []
    for index, before in enumerate(bank_ids[:-1]):
        then, after = periods[index + 1], bank_ids[index + 1]
        if before == after:
            continue
        transition.append({"reportingPeriod": then, "addedBankRssds": sorted(after - before, key=int),
                           "departedBankRssds": sorted(before - after, key=int),
                           "oneSideHasNoObservedLink": not before or not after})
    missing = [period for period, group in zip(periods, members) if not group]
    if not bank_ids[0]:
        status = "no-formation-bank-link"
    elif not bank_ids[-1]:
        status = "no-target-bank-link"
    elif missing:
        status = "intermediate-quarter-without-link"
    elif transition:
        status = "reported-membership-changed"
    else:
        status = "same-reported-membership-through-target"
    return {"formationBanks": members[0], "targetBanks": members[-1], "missingPeriods": missing,
            "quarterlyChanges": transition, "relationshipStatus": status,
            "sameReportedBankIdsAtBothEndpoints": bool(bank_ids[0]) and bank_ids[0] == bank_ids[-1]}


def source_body(directory, spec, url):
    if spec["source"] != url or Path(spec["file"]).name != spec["file"]:
        raise ValueError(f"Invalid registered source {spec['file']}")
    incoming = directory / spec["file"]
    body = incoming.read_bytes() if incoming.exists() else load_body(spec)
    if sha256(body).hexdigest() != spec["sha256"] or len(body) != spec["bytes"]:
        raise ValueError(f"Unregistered source {spec['file']}")
    return body


def review_scope(directory, sources, reports):
    if sources.keys() != SCOPE_CHECKS.keys() | BRIDGE_SOURCES.keys():
        raise ValueError("Original acquisition checks differ from the registered cases")
    visible_blocks = runpy.run_path(Path(__file__).with_name("read-valuation-bank-eps-notes.py"))["visible_blocks"]
    results = {}
    for filename, spec in SCOPE_CHECKS.items():
        body = source_body(directory, sources[filename], spec["source"])
        filing = " ".join(" ".join(visible_blocks(body)).split())
        if not all(re.search(pattern, filing) for pattern in spec["patterns"]):
            raise ValueError(f"Original acquisition evidence disagrees in {filename}")
        parent, bank = spec["holdingCompanyRssd"], spec["bankRssd"]
        first, second = spec["firstPeriod"], spec["secondPeriod"]
        before, after = (
            {r["bankRssd"]: r for r in reports[period][parent]} for period in (first, second)
        )
        if bank not in before or (filename.startswith("keycorp") and bank in after) or (
                filename.startswith("umb") and (before.keys() != after.keys() or
                before[bank]["reportedAssetsThousandsUsd"] >= after[bank]["reportedAssetsThousandsUsd"])
        ):
            raise ValueError(f"The regulated-entity report pattern differs for {filename}")
        results[filename] = {"filing": {**preserve(body), "source": spec["source"]},
                             "holdingCompanyRssd": parent, "bankRssd": bank,
                             "firstPeriod": first, "firstBank": before[bank],
                             "secondPeriod": second, "secondBank": after.get(bank),
                             "firstBankRssds": sorted(before, key=int), "secondBankRssds": sorted(after, key=int)}
    return results


def cbtx_bridge(directory, sources, formations):
    visible = runpy.run_path(Path(__file__).with_name("read-valuation-bank-eps-notes.py"))["visible_blocks"]
    originals = {file: source_body(directory, sources[file], url) for file, url in BRIDGE_SOURCES.items()}
    response = json.loads(originals["cbtx-formation-sdi.json"])
    meta = response["meta"]
    if (meta["parameters"]["filters"], meta["parameters"]["fields"], meta["total"],
            response["totals"]["count"], len(response["data"])) != (CBTX_FILTER, FIELDS, 2, 2, 2):
        raise ValueError("The CommunityBank of Texas direct-ownership cross-check has incomplete SDI records")
    banks = {entry["data"]["REPDTE"]: entry["data"] for entry in response["data"]}
    merger = " ".join(" ".join(visible(originals["cbtx-2022-merger.htm"])).split())
    if not all(term in merger for term in ("Effective October 1, 2022", "formerly known as CBTX, Inc.",
                                          "Allegiance Bank as the surviving entity")):
        raise ValueError("The filed Stellar Bancorp merger and charter history differ")
    reviews = {}
    for period, file in zip(CBTX_PERIODS, ("cbtx-2020q1.htm", "cbtx-2020q2.htm")):
        cohort, = [row for row in formations if row["period"] == period]
        holding, = [row for row in cohort["rows"] if row["cik"] == CBTX_CIK]
        bank_date = period.replace("-", "")
        bank = banks[bank_date]
        filing = holding["filing"]
        report = " ".join(" ".join(visible(originals[file])).split())
        if (holding["rssd"], filing["source"], bank["RSSDID"], bank["RSSDHCR"], bank["CERT"], bank["ID"]) != (
                CBTX_PARENT, BRIDGE_SOURCES[file], CBTX_BANK, CBTX_TOP_HOLDER, 3363, f"3363_{bank_date}"
        ) or "wholly-owned subsidiary, CommunityBank of Texas, N.A." not in report:
            raise ValueError("CBTX direct ownership disagrees with the frozen filing or bank report")
        reviews[period] = {"issuerCik": CBTX_CIK, "directParentRssd": CBTX_PARENT,
                           "regulatoryTopHolderRssd": CBTX_TOP_HOLDER, "formationBankReport": bank,
                           "originalFormationFiling": filing, "classification": "direct-ownership-confirmed",
                           "laterMergerChangesScope": "2022-10-01"}
    return {"formationCases": reviews, "sources": {
        file: {**preserve(body), "source": BRIDGE_SOURCES[file]} for file, body in originals.items()
    }}


def replay(directory, registration, output_path):
    if output_path.exists():
        raise ValueError(f"Receipt already exists: {output_path}")
    registered = registration.read_bytes()
    plan = json.loads(registered)
    if plan["schemaVersion"] != 1:
        raise ValueError("Unsupported bank relationship registration")
    originals = original_ledgers(plan["originals"])
    jobs = cohort_jobs(originals)
    if jobs.keys() != plan["reports"].keys():
        raise ValueError("Registered FDIC reports do not cover the frozen fiscal quarters")
    reports = {}
    pins = {}
    for period, parents in jobs.items():
        spec = plan["reports"][period]
        body = source_body(directory, spec, query(period, parents)[1])
        reports[period] = read_report(body, period, parents)
        pins[period] = {**preserve(body), "source": spec["source"],
                        "index": json.loads(body)["meta"]["index"]}
    outcomes = {x["decisionAt"]: x for x in originals["outcomes"]}
    bridge = cbtx_bridge(directory, plan["scopeSources"], originals["formation"])
    all_details = []
    summaries = []
    for f in originals["formation"]:
        decision, start = f["decisionAt"], f["period"]
        target = outcomes[decision]["targetPeriod"]
        paired = {case["formation"]["cik"] for case in outcomes[decision]["cases"]
                  if complete(case["formation"]) and complete(case["target"])}
        rows = {}
        for holding in f["rows"]:
            cik, rssd = holding["cik"], holding["rssd"]
            rows.setdefault(cik, {"cik": cik, "holdingCompanyRssd": rssd, "issuer": holding["issuer"],
                                  "ticker": holding["ticker"], "hasBothFinancialEndpoints": cik in paired,
                                  **relationships(start, target, rssd, reports)})
        if recovery := bridge["formationCases"].get(start):
            case = rows[recovery["issuerCik"]]
            if case["formationBanks"] or not case["targetBanks"]:
                raise ValueError("CBTX no longer needs the registered historical direct-ownership bridge")
            case["directOwnershipEvidence"] = recovery
        rows = list(rows.values())
        all_details.append({"decisionAt": decision, "formationFiscalPeriod": start, "targetFiscalPeriod": target, "issuers": rows})
        summary = Counter(r["relationshipStatus"] for r in rows)
        paired_summary = Counter(r["relationshipStatus"] for r in rows if r["hasBothFinancialEndpoints"])
        if sum(paired_summary.values()) != len(paired):
            raise ValueError(f"Five-year capital comparisons include an issuer outside {decision}")
        summaries.append({"decisionAt": decision, "formationFiscalPeriod": start, "targetFiscalPeriod": target,
                          "distinctIssuerPairsReviewed": len(rows), "relationshipStatuses": dict(sorted(summary.items())),
                          "formationBankLinks": sum(bool(r["formationBanks"]) for r in rows),
                          "formationLinksIncludingDirectOwnershipProof": sum(
                              bool(r["formationBanks"]) or "directOwnershipEvidence" in r for r in rows
                          ),
                          "targetBankLinks": sum(bool(r["targetBanks"]) for r in rows),
                          "reportedChangesWithMatchingEndpoints": sum(
                              r["sameReportedBankIdsAtBothEndpoints"] and bool(r["quarterlyChanges"]) for r in rows
                          ),
                          "financialPairs": len(paired), "financialPairRelationshipStatuses": dict(sorted(paired_summary.items()))})
    result = {"schemaVersion": 1, "mode": "dated-fdic-bank-high-holder-reconciliation", "fund": "KRE",
              "registrationSha256": sha256(registered).hexdigest(), "originals": plan["originals"],
              "policy": "Use quarterly SDI records to corroborate bank and trust-company RSSDs and their regulatory top holders. Retain the reported charter class. The archive can include revisions. A top-holder link does not establish deposit-insurance status, an immediate parent, original public availability, or organic financial comparability.",
              "sources": pins, "acquisitionChecks": review_scope(directory, plan["scopeSources"], reports),
              "directOwnershipBridge": bridge,
              "formations": summaries, "sourceCodeSha256": sha256(Path(__file__).read_bytes()).hexdigest(),
              "detail": preserve(gzip.compress((json.dumps(all_details, separators=(",", ":")) + "\n").encode(), mtime=0))}
    with output_path.open("x", encoding="utf-8") as output:
        json.dump(result, output, indent=2)
        output.write("\n")


def main():
    arguments = argparse.ArgumentParser(description=__doc__)
    subcommands = arguments.add_subparsers(dest="command", required=True)
    for name in ("capture", "replay"):
        command = subcommands.add_parser(name)
        command.add_argument("directory", type=Path)
        command.add_argument("registration", type=Path)
        if name == "replay":
            command.add_argument("output", type=Path)
    args = arguments.parse_args()
    if args.command == "capture":
        capture(args.directory, args.registration)
    else:
        replay(args.directory, args.registration, args.output)


if __name__ == "__main__":
    main()
