"""Screen frozen bank outcome windows for charter transactions and dated SEC events."""

import argparse
from bisect import bisect_left
from collections import Counter, defaultdict
from datetime import date
from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re
from urllib.parse import urlencode


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("bank_tangible", HERE.with_name("valuation-research-bank-tangible.py"))
BANK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BANK)
SOURCE = BANK.SOURCE
SDI = BANK.load_script("valuation-research-bank-subsidiaries")
SHARE_BASIS = BANK.load_script("read-valuation-bank-share-basis")
HISTORY = "https://api.fdic.gov/banks/history"
DOLT = "https://www.dolthub.com/api/v1alpha1/post-no-preference/stocks"
FIRST, LAST = "2014-03-31", "2025-12-31"
FIELDS = "TRANSNUM,CERT,ORG_ROLE_CDE,INSTNAME,CHANGECODE,CHANGECODE_DESC,EFFDATE,PROCDATE,UNINUM"
LIMIT = 1000
COMBINATIONS = {211, 221, 223, 224, 810, 811, 820}
BRANCH_PURCHASE = 712
COMPLETION_FORMS = {"8-K", "8-K/A"}
SPLIT_TAG = "StockholdersEquityNoteStockSplitConversionRatio1"


def day(text):
    try:
        return date.fromisoformat(text[:10]).isoformat()
    except ValueError:
        return None


def batches(values, size):
    for offset in range(0, len(values), size):
        yield offset // size + 1, values[offset:offset + size]


def pin_raw(body, source):
    checksum = SOURCE.digest(body)
    path = SOURCE.OBJECTS / checksum
    if path.exists():
        if path.read_bytes() != body:
            raise ValueError(f"Conflicting archive object {checksum}")
    else:
        with path.open("xb") as handle:
            handle.write(body)
    return {"sha256": checksum, "bytes": len(body), "source": source}


def read_page(args, kind, number, url, pins):
    filename = f"{kind}-{number:02d}.json"
    if args.source_receipt:
        if filename not in args.replay_sources:
            raise FileNotFoundError(filename)
        saved = args.replay_sources[filename]
        if saved["source"] != url:
            raise ValueError(f"Archived query changed: {filename}")
        body = SDI.load_body(saved)
    else:
        body = (args.directory / filename).read_bytes()
    pins[filename] = pin_raw(body, url)
    return json.loads(body)


def structure_batches(args, kind, field, values, pins):
    results, vintages = {}, {}
    for number, chunk in batches(values, 24):
        clause = f"{field}:({' OR '.join(map(str, chunk))})"
        filters = "ORG_ROLE_CDE:FI AND "
        if field == "CERT":
            filters += f"EFFDATE:[{FIRST} TO {LAST}] AND "
        filters += clause
        query = {"filters": filters, "fields": FIELDS, "limit": LIMIT, "format": "json"}
        dataset = read_page(args, kind, number, f"{HISTORY}?{urlencode(query)}", pins)
        meta = dataset["meta"]
        records = [result["data"] for result in dataset["data"]]
        if (meta["parameters"]["filters"] != filters or meta["parameters"]["fields"] != FIELDS or
                len(records) >= LIMIT or meta["total"] != len(records) or dataset["totals"]["count"] != len(records)):
            raise ValueError(f"FDIC history query is incomplete or differs from the registered filter: {kind} {number}")
        vintages.update({meta["index"]["name"]: meta["index"]["createTimestamp"]})
        for row in records:
            if row[field] not in chunk or row["ORG_ROLE_CDE"] != "FI" or not day(row["EFFDATE"]) or not day(row["PROCDATE"]):
                raise ValueError(f"Invalid original FDIC history row: {row}")
            ident = row["ID"]
            if ident in results:
                raise ValueError(f"Repeated FDIC history ID: {ident}")
            results[ident] = row
    if len(vintages) != 1:
        raise ValueError(f"FDIC history responses came from different indexes: {vintages}")
    return results, vintages


def market_splits(args, revision, tickers, pins):
    signals = defaultdict(list)
    pending = []
    for number, chunk in batches(tickers, 20):
        names = ",".join(json.dumps(ticker) for ticker in chunk)
        sql = (f"SELECT act_symbol,ex_date,to_factor,for_factor FROM split AS OF '{revision}' "
               f"WHERE act_symbol IN ({names}) AND ex_date>'{FIRST}' AND ex_date<='{LAST}' ORDER BY act_symbol,ex_date LIMIT 500")
        try:
            result = read_page(args, "dolt-splits", number, f"{DOLT}?{urlencode({'q': sql})}", pins)
        except FileNotFoundError:
            pending.extend(chunk)
            continue
        if (result["query_execution_status"] != "Success" or result["repository_owner"] != "post-no-preference" or
                result["repository_name"] != "stocks" or result["sql_query"] != sql or len(result["rows"]) >= 500):
            raise ValueError("The pinned stock-split query is incomplete or differs from the cohort request")
        for row in result["rows"]:
            ticker, ex_date = row["act_symbol"], row["ex_date"]
            if (ticker not in chunk or day(ex_date) != ex_date or not FIRST < ex_date <= LAST or
                    any(item["ex_date"] == ex_date for item in signals[ticker]) or
                    not float(row["to_factor"]) > 0 or not float(row["for_factor"]) > 0):
                raise ValueError(f"Invalid market split candidate: {row}")
            signals[ticker].append(row)
    return signals, sorted(pending)


def quarter_certificate_sets(sources):
    response = {}
    certificates = set()
    for period, pin in sources.items():
        body = SDI.load_body(pin)
        rows = json.loads(body)["data"]
        parents = defaultdict(set)
        for entry in rows:
            row = entry["data"]
            if row["REPDTE"] != period.replace("-", "") or row["ID"] != f"{row['CERT']}_{row['REPDTE']}":
                raise ValueError(f"Wrong historical FDIC source period: {entry}")
            parents[str(row["RSSDHCR"])].add(row["CERT"])
            certificates.add(row["CERT"])
        response[period] = parents
    return response, sorted(certificates)


def member_windows(quarters, schedule, issuer):
    parent = issuer["holdingCompanyRssd"]
    departure = issuer.get("formationBanks", [])
    arrival = issuer.get("targetBanks", [])
    windows = {d: set(quarters[d].get(parent, set())) for d in schedule}
    for date_, original_banks in ((schedule[0], departure), (schedule[-1], arrival)):
        verified = {row["fdicCertificate"] for row in original_banks}
        if verified != windows[date_]:
            # The direct ownership receipt can explicitly recover a bank under a different regulatory top holder.
            windows[date_].update(verified)
    return windows


def effective_members(windows, when):
    schedule = sorted(windows)
    after = bisect_left(schedule, when)
    before = after - 1
    if before < 0 or after >= len(schedule):
        return set(), set()
    return windows[schedule[before]], windows[schedule[after]]


def summarize_transactions(windows, events_by_cert, counterparties):
    earliest, latest = min(windows), max(windows)
    candidates = {row["ID"]: row for certificates in windows.values() for cert in certificates for row in events_by_cert[cert]
                  if earliest < day(row["EFFDATE"]) <= latest}
    events = []
    for transnum in sorted({row["TRANSNUM"] for row in candidates.values()}):
        own = [row for row in candidates.values() if row["TRANSNUM"] == transnum]
        when = {day(row["EFFDATE"]) for row in own}
        if len(when) != 1:
            raise ValueError(f"Inconsistent transaction effective dates: {transnum}")
        [effective] = when
        before, after = effective_members(windows, effective)
        in_scope = before | after
        linked = [row for row in own if row["CERT"] in in_scope]
        if not linked:
            continue
        codes = {row["CHANGECODE"] for row in linked}
        linked_certs = {row["CERT"] for row in linked}
        parties = counterparties.get(transnum, linked)
        certified = [row for row in parties if isinstance(row.get("CERT"), int) and row["CERT"] > 0 and day(row["EFFDATE"]) == effective]
        external = {row["CERT"] for row in certified if row["CERT"] not in in_scope and row["CHANGECODE"] in COMBINATIONS}
        survivors = {row["CERT"] for row in certified if row["CHANGECODE"] in (810, 811)}
        outgoing = {row["CERT"] for row in certified if row["CHANGECODE"] in (211, 221, 223, 224)}
        charters_survive = sorted(linked_certs & before & after & survivors)
        if survivors and outgoing and external:
            direction = "external-bank-combination"
        elif survivors and outgoing and len(survivors | outgoing) > 1:
            direction = "combination-within-reported-charter-set"
        elif codes & COMBINATIONS:
            direction = "bank-reorganization-or-unresolved-counterparty"
        elif BRANCH_PURCHASE in codes:
            direction = "reported-branch-purchase"
        else:
            continue
        events.append({"transaction": transnum, "effective": effective, "classification": direction,
                       "linkedCertificates": sorted(linked_certs), "survivingUnchangedCertificates": charters_survive,
                       "reportedCertificatesBefore": sorted(before), "reportedCertificatesAfter": sorted(after),
                       "participants": sorted(parties, key=lambda row: row["ID"])})
    return sorted(events, key=lambda x: (x["effective"], x["transaction"]))


def filed_timeline(cik, source_files):
    root = json.loads(SOURCE.archived(source_files["submissions.json.gz"]))
    if int(root["cik"]) != int(cik):
        raise ValueError(f"Wrong SEC submissions CIK {cik}")
    documents = [root["filings"]["recent"]]
    missing = []
    for part in root["filings"]["files"]:
        if part["filingTo"] < FIRST or part["filingFrom"] > "2026-03-31":
            continue
        ref = source_files.get(part["name"] + ".gz")
        if not ref:
            missing.append(part["name"])
            continue
        original = json.loads(SOURCE.archived(ref))
        dates = original["filingDate"]
        if len(dates) != part["filingCount"] or min(dates) != part["filingFrom"] or max(dates) != part["filingTo"]:
            missing.append(part["name"] + ":coverage-differs")
        documents.append(original)
    found = {}
    for group in documents:
        elements = ("accessionNumber", "form", "filingDate", "reportDate", "acceptanceDateTime", "primaryDocument", "items")
        if len({len(group[k]) for k in elements}) != 1:
            raise ValueError(f"Inconsistent SEC columns {cik}")
        for access, form, filed, reported, accepted, filename, items in zip(*(group[x] for x in elements)):
            if form not in COMPLETION_FORMS or "2.01" not in {item.strip() for item in items.split(",")}:
                continue
            effective = day(reported) or day(filed)
            if not effective or not FIRST < effective <= LAST:
                continue
            if not re.fullmatch(r"\d{10}-\d{2}-\d{6}", access) or not re.fullmatch(r"[A-Za-z0-9_.-]+", filename):
                raise ValueError(f"Invalid SEC event metadata for {cik}: {access}")
            item = {"accession": access, "reportedEventDate": effective, "form": form, "filed": filed,
                    "acceptedAt": accepted, "dateBasis": "report-date" if day(reported) else "filing-date",
                    "source": f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{access.replace('-', '')}/{filename}"}
            if found.setdefault(access, item) != item:
                raise ValueError(f"Conflicting SEC transaction notice {access}")
    return sorted(found.values(), key=lambda row: (row["reportedEventDate"], row["filed"], row["accession"])), missing


def tagged_splits(cik, source_files):
    ref = source_files["facts.json.gz"]
    company = json.loads(SOURCE.archived(ref))
    if int(company["cik"]) != int(cik):
        raise ValueError(f"Incorrect split facts CIK {cik}")
    entries = company["facts"].get("us-gaap", {}).get(SPLIT_TAG, {}).get("units", {})
    return sorted([{"accession": row["accn"], "start": row.get("start"), "end": row["end"], "filed": row["filed"],
                    "ratioAsTagged": row["val"], "unit": unit} for unit, rows in entries.items() for row in rows
                   if FIRST < row["end"] <= LAST and row["val"] not in (0, 1)],
                  key=lambda row: (row["end"], row["filed"], row["accession"], row["start"] or ""))


def filing_html(args, filename, url, pins):
    if filename not in pins:
        if args.source_receipt:
            pin = args.replay_sources[filename]
            if pin["source"] != url:
                raise ValueError(f"Reviewed filing path changed: {filename}")
            pins[filename] = pin
        else:
            path = args.directory / filename
            raw, checksum = SOURCE.stage_html(path)
            pins[filename] = {"sha256": checksum, "source": url, "originalSha256": SOURCE.digest(raw)}
    body = SOURCE.archived(pins[filename]["sha256"])
    if SOURCE.digest(body) != pins[filename]["originalSha256"]:
        raise ValueError(f"Reviewed filing is corrupt: {filename}")
    return SOURCE.NOTES.visible_blocks(body)


def review_share_basis(args, pins, ticker, market, filing_rows, position, company):
    if ticker not in ("FFIN", "SNV") or not market or position is None:
        return None
    expected = {"FFIN": {"2014-06-02": 2, "2019-06-03": 2}, "SNV": {"2014-05-19": 1 / 7}}[ticker]
    if any(expected.get(row["ex_date"]) != float(row["to_factor"]) / float(row["for_factor"]) for row in market):
        raise ValueError(f"A market share action for {ticker} differs from reviewed terms")
    findings, blocks = [], []
    for filing in filing_rows:
        if not filing or not SOURCE.safe_source(position["formation"]["cik"], filing):
            raise ValueError(f"Incomplete original source for {ticker}")
        access, period = filing["accession"], filing["periodEnd"]
        raw = filing_html(args, access + ".html.gz", filing["source"], pins)
        issued = SOURCE.fact_values(company, "CommonStockSharesIssued", "shares", access, None, period)
        equity = SOURCE.fact_values(company, "StockholdersEquity", "USD", access, None, period)
        if len(issued) != 1 or len(equity) != 1:
            raise ValueError(f"Non-unique original share or equity fact: {access}")
        evidence = SHARE_BASIS.fiscal_balance(raw, period, ticker, int(min(issued)), int(min(equity)))
        treasury = SOURCE.fact_values(company, "TreasuryStockShares", "shares", access, None, period)
        outstanding = SOURCE.fact_values(company, "CommonStockSharesOutstanding", "shares", access, None, period)
        if ((treasury and treasury != {evidence["filedTreasuryShares"]}) or
                (outstanding and outstanding != {evidence["filedOutstandingShares"]})):
            raise ValueError(f"Filed labels disagree with the tagged share amounts: {access}")
        findings.append({"filing": filing, **evidence})
        blocks.append(raw)
    proof = ""
    if ticker == "SNV":
        proof = " ".join(filing_html(args, *SHARE_BASIS.SYNOVUS_NOTICE, pins))
    return SHARE_BASIS.reconcile(ticker, *findings, blocks, position, proof)


def run(args):
    pins, dependencies = {}, {}

    def receipt(name):
        data, dependencies[name] = SOURCE.receipt(name)
        return data

    relations = receipt("bank-subsidiaries-receipt")
    foundation = receipt("bank-fundamentals-freeze")
    identity = receipt("bank-identity-receipt")
    raw_shares = receipt("bank-share-bridge-receipt")
    tangible = receipt("bank-tangible-receipt")
    if (relations["originals"]["formation"] != dependencies["bank-fundamentals-freeze"] or
            raw_shares["dependencySha256"]["bankRelationships"] != dependencies["bank-subsidiaries-receipt"] or
            tangible["dependencySha256"]["bank-share-bridge-receipt"] != dependencies["bank-share-bridge-receipt"]):
        raise ValueError("The scope inputs refer to different frozen cohorts")
    history = json.loads(SOURCE.archived(relations["detail"]))
    history_tickers = sorted({row["ticker"] for cohort in history for row in cohort["issuers"]})
    if any(not re.fullmatch(r"[A-Z0-9.-]+", ticker) for ticker in history_tickers):
        raise ValueError("Invalid frozen market symbol")
    quarters, certs = quarter_certificate_sets(relations["sources"])
    first_rows, vintage = structure_batches(args, "fdic-certificates", "CERT", certs, pins)
    transactions = sorted({row["TRANSNUM"] for row in first_rows.values() if row["CHANGECODE"] in COMBINATIONS})
    other_rows, second_vintage = structure_batches(args, "fdic-participants", "TRANSNUM", transactions, pins)
    if vintage != second_vintage:
        raise ValueError("FDIC participants and certificate searches used different source indexes")
    if not all(first_rows[key] == other_rows[key] for key in first_rows if first_rows[key]["CHANGECODE"] in COMBINATIONS):
        raise ValueError("FDIC participant lookup lost one of the registered original bank events")
    checked = defaultdict(list)
    for row in first_rows.values():
        if row["CHANGECODE"] in COMBINATIONS | {BRANCH_PURCHASE}:
            checked[row["CERT"]].append(row)
    parties = defaultdict(list)
    for row in other_rows.values():
        parties[row["TRANSNUM"]].append(row)
    splits, pending = market_splits(args, identity["marketRevision"], history_tickers, pins)
    tang = {(cohort["decisionAt"], row["cik"], row["key"]): row
            for cohort in json.loads(SOURCE.archived(tangible["detail"])) for row in cohort["cases"]}
    share_cases = {(cohort["decisionAt"], *SOURCE.key(row["formation"])): row
                   for cohort in json.loads(SOURCE.archived(raw_shares["detail"])) for row in cohort["cases"]}
    by_issuer = {(decision, cik): (key, row) for (decision, cik, key), row in share_cases.items()}
    if len(by_issuer) != len(share_cases):
        raise ValueError("A cohort contains more than one class for a bank issuer")
    original_outcome = receipt("bank-fundamentals-observed")
    if raw_shares["dependencySha256"]["originalOutcomes"] != dependencies["bank-fundamentals-observed"]:
        raise ValueError("The original outcome accessions differ from the share ledger")
    original_filings = (
        BANK.formation_rows(json.loads(SOURCE.archived(foundation["detail"])), "rows", "filing"),
        BANK.formation_rows((row for row in json.loads(SOURCE.archived(original_outcome["detail"])) if row["horizon"] == 5),
                            "cases", "target"),
    )

    @lru_cache(maxsize=None)
    def disclosures(cik):
        inputs = foundation["sources"][cik]
        notices, missing = filed_timeline(cik, inputs)
        return notices, missing, tagged_splits(cik, inputs)

    @lru_cache(maxsize=4)
    def share_facts(cik):
        data = json.loads(SOURCE.archived(foundation["sources"][cik]["facts.json.gz"]))
        if int(data["cik"]) != int(cik):
            raise ValueError(f"Share fact issuer mismatch: {cik}")
        return data["facts"]["us-gaap"]

    data, rollup = [], []
    for cohort in history:
        start, end = cohort["formationFiscalPeriod"], cohort["targetFiscalPeriod"]
        schedule = list(SDI.quarter_sessions(start, end))
        decision = cohort["decisionAt"]
        counts, rows = Counter(), []
        for case in cohort["issuers"]:
            cik, ticker = case["cik"], case["ticker"]
            notices, missing, xbrl = disclosures(cik)
            notices = [row for row in notices if start < row["reportedEventDate"] <= end]
            xbrl = [row for row in xbrl if start < row["end"] <= end]
            market = [row for row in splits[ticker] if start < row["ex_date"] <= end]
            systems = member_windows(quarters, schedule, case)
            events = summarize_transactions(systems, checked, parties)
            external = [row for row in events if row["classification"] == "external-bank-combination"]
            unchanged = case["relationshipStatus"] == "same-reported-membership-through-target"
            position = by_issuer.get((decision, cik))
            capital = position and SOURCE.pair_has_capital(position[1])
            reviewed = None
            if position and ticker in ("FFIN", "SNV") and market:
                filing_rows = [index.get((decision, cik, position[0])) for index in original_filings]
                reviewed = review_share_basis(args, pins, ticker, market, filing_rows, position[1], share_facts(cik))
            hanmi = None
            if ticker == "HAFC" and xbrl:
                notice = " ".join(filing_html(args, *SHARE_BASIS.HANMI_NOTICE, pins))
                if not re.search(r"1-for-8 reverse stock split.{0,90}December 16, 2011", notice, re.I):
                    raise ValueError("Hanmi's original reverse-split notice changed")
                hanmi = {"documentedPreWindowEvent": "2011-12-16", "source": SHARE_BASIS.HANMI_NOTICE[1],
                         "status": "in-window-tag-date-unsupported-by-original-action-notice"}
            tangible_case = tang.get((decision, cik, position[0])) if position else None
            tangible_ready = bool(tangible_case and tangible_case["bothBankLinksAndEarnings"] and
                                  all(tangible_case[side]["status"] == "reconciled" for side in ("formation", "target")))
            flags = {"externalBankCombination": bool(external), "externalCombinationWithUnchangedMembership": bool(external and unchanged),
                     "secItem201Signal": bool(notices), "bankScopeOrSecSignal": bool(events or notices),
                     "pinnedMarketSplitSignal": bool(market), "taggedSplitSignal": bool(xbrl), "missingSecCatalogSegment": bool(missing)}
            counts["issuers"] += 1
            for flag, present in flags.items():
                counts[flag] += present
            counts["tangibleEarningsAndBankLinks"] += tangible_ready
            counts["tangibleWithExternalBankCombination"] += tangible_ready and bool(external)
            counts["tangibleWithSecOrBankScopeSignal"] += tangible_ready and bool(events or notices)
            counts["filingReconciledShareActions"] += reviewed is not None
            counts["additionalPairedCommonBookAndShares"] += reviewed is not None and not capital
            counts["additionalPairedCommonEarningsBookAndShares"] += reviewed is not None and not capital and all(
                position[1][side]["earnings"] is not None for side in ("formation", "target"))
            rows.append({"cik": cik, "ticker": ticker, "relationship": case["relationshipStatus"],
                         "bothEndpointsHaveCommonBookAndShares": bool(capital), "tangibleEarningsAndBankLinks": tangible_ready,
                         "certificatesByQuarter": {k: sorted(v) for k, v in systems.items()},
                         "fdicTransactions": events, "secItem201Filings": notices, "missingSecCatalogSegments": missing,
                         "marketSplitCandidates": market, "taggedSplitCandidates": xbrl,
                         "reviewedShareBasis": reviewed, "taggedSplitDateReview": hanmi,
                         "marketQueryCovered": ticker not in pending, **flags})
        dates = {key: cohort[key] for key in ("decisionAt", "formationFiscalPeriod", "targetFiscalPeriod")}
        data.append({**dates, "cases": rows})
        rollup.append({**dates, **counts})
    output = {"schemaVersion": 1, "mode": "bank-scope-and-share-action-screen", "dependencySha256": dependencies,
              "policy": "Link completed FDIC transactions to charter memberships bracketing each effective date and retain reported "
                        "SEC Item 2.01 events as filing signals. Reconcile the in-window stock actions against original issuer filings "
                        "where source review establishes the fiscal share basis. Financial scope remains a separate source requirement.",
              "sources": pins, "fdicIndex": vintage, "marketRevision": identity["marketRevision"],
              "marketSymbolsWithoutPinnedQuery": pending, "sourceCodeSha256": {path.name: SOURCE.digest(path.read_bytes()) for path in
                  (HERE, Path(SDI.__file__), Path(SHARE_BASIS.__file__), Path(BANK.__file__), Path(SOURCE.__file__), Path(SOURCE.NOTES_PARSER))},
              "detail": SOURCE.store(data), "formations": rollup}
    with args.output.open("x") as handle:
        json.dump(output, handle, indent=2)
        handle.write("\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/scope"))
    parser.add_argument("--source-receipt", type=Path, help="Replay exact stored API response objects")
    parser.add_argument("--output", type=Path, required=True)
    options = parser.parse_args()
    options.replay_sources = json.loads(options.source_receipt.read_bytes())["sources"] if options.source_receipt else {}
    run(options)
