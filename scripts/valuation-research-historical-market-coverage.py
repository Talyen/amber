"""Measure public market evidence against the fixed historical ranking portfolios."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from hashlib import sha256
from io import StringIO
import csv
import json
import math
from pathlib import Path
import runpy
import re
from time import sleep
from zipfile import ZipFile


HERE = Path(__file__).parent
MARKET = runpy.run_path(str(HERE / "valuation-research-historical-market-sources.py"))
CTA = runpy.run_path(str(HERE / "valuation-research-cta-price-screen.py"))
FORM25 = runpy.run_path(str(HERE / "valuation-research-form25-classes.py"))
RESEARCH, STUDY = MARKET["RESEARCH"], MARKET["STUDY"]
FUND_CIK = {"SPY": "0000884394", "MDY": "0000936958", "IJR": "0001100663"}
DELIST_FORMS = {"25", "25/A", "25-NSE", "25-NSE/A"}


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def master_indexes(first, last):
    for year in range(int(first[:4]), int(last[:4]) + 1):
        for quarter in range(1, 5):
            month = 3 * quarter - 2
            if f"{year}-{month + 2:02d}" < first[:7] or f"{year}-{month:02d}" > last[:7]:
                continue
            yield f"{year}q{quarter}.zip", f"https://www.sec.gov/Archives/edgar/full-index/{year}/QTR{quarter}/master.zip"


def delisting_notices(directory, first, last, eligible):
    notices, sources = defaultdict(set), {}
    for name, url in master_indexes(first, last):
        path = directory / name
        sources[name] = {"url": url, "sha256": digest(path)}
        with ZipFile(path) as archive, archive.open("master.idx") as index:
            for line in index:
                fields = line.decode("latin-1").strip().split("|", maxsplit=4)
                if len(fields) != 5:
                    continue
                cik, _, form, filed, filename = fields
                if form in DELIST_FORMS and first <= filed <= last and cik.zfill(10) in eligible:
                    notices[cik.zfill(10)].add("https://www.sec.gov/Archives/" + filename)
    return notices, sources


def positive(value):
    number = Decimal(value or "0")
    return number.is_finite() and number > 0


def classify_notices(notices, directory, collect):
    if collect:
        directory.mkdir(exist_ok=True)
    requests = sorted((url, issuer) for issuer, urls in notices.items() for url in urls)

    def classify(request):
        url, issuer = request
        if not re.fullmatch(r"https://www\.sec\.gov/Archives/edgar/data/[0-9]+/[0-9-]+\.txt", url):
            raise ValueError(f"Unexpected Form 25 archive path: {url}")
        name = issuer + "-" + url.rsplit("/", 1)[-1]
        if collect and not (directory / name).exists():
            sleep(0.35)
            MARKET["archive_response"](directory, name, url)
        return url, FORM25["classify"]((directory / name).read_bytes(), issuer)

    classes = defaultdict(list)
    source_pins = {}
    with ThreadPoolExecutor(max_workers=3) as pool:
        for url, record in pool.map(classify, requests):
            classes[record["issuerId"]].append(record["class"])
            source_pins[url] = {"sha256": record["sha256"], "class": record["class"]}
    return classes, source_pins


def weighted_sum(weights, evidence, field):
    return math.fsum(weight for security, weight in weights.items() if evidence[security][field])


def portfolio_coverage(formation, evidence):
    portfolios = {**formation["portfolios"], **{name + "-rank-weighted": ranks for name, ranks in formation["rankWeights"].items()}}
    weights = {name: {row["securityId"]: row["weight"] for row in portfolio["intended"]}
               for name, portfolio in portfolios.items() if portfolio["intended"]}
    summary = {}
    for name, intended in weights.items():
        if not math.isclose(math.fsum(intended.values()), 1, abs_tol=1e-9):
            raise ValueError(f"Original portfolio weights do not add to one: {name}")
        summary[name] = {
            "positions": len(intended),
            "weightWithBothCloseLeads": weighted_sum(intended, evidence, "bothCloseLeads"),
            "weightWithTerminalClassAndClose": weighted_sum(intended, evidence, "terminalClassAndClose"),
            "weightWithContinuingInputsLead": weighted_sum(intended, evidence, "continuingInputsLead"),
        }
    paired = {}
    for group in ("combined", "large", "mid", "small"):
        for prefix in (group, "neutral-" + group):
            for suffix in ("", "-rank-weighted"):
                candidate = prefix + "-normalized-cash-yield" + suffix
                for strategy in ("fair-value-gap", "shareholder-irr", "eligible-equal-weight"):
                    reference = (group + "-" + strategy) if strategy == "eligible-equal-weight" else prefix + "-" + strategy + suffix
                    if candidate not in weights or reference not in weights:
                        continue
                    left, right = weights[candidate], weights[reference]
                    ids = (left.keys() | right.keys())
                    difference = {sid: abs(left.get(sid, 0) - right.get(sid, 0)) / 2 for sid in ids}
                    paired[candidate + "-versus-" + reference] = {
                        "oneSidedDifferentialWeight": math.fsum(difference.values()),
                        "oneSidedDifferentialWeightWithoutBothCloseLeads": math.fsum(
                            weight for sid, weight in difference.items() if not evidence[sid]["bothCloseLeads"]),
                        "oneSidedDifferentialWeightWithoutContinuingInputsLead": math.fsum(
                            weight for sid, weight in difference.items() if not evidence[sid]["continuingInputsLead"]),
                    }
    return summary, paired


def screen(archive, collect_form25=False, positions_output=None):
    receipt, formation = MARKET["freeze"](archive)
    study = archive / STUDY
    policy = formation["policy"]
    entry, terminal, exit_date = policy["scheduledEntryAt"][:10], policy["terminalHoldingsDate"], policy["portfolioExitAt"][:10]
    sessions = (entry, terminal, exit_date)
    directory = study / "market"
    collection_path = study / "market-sources.json"
    collection = json.loads(collection_path.read_bytes())
    if collection["formationSha256"] != receipt["formationSha256"]:
        raise ValueError("Market collection requires the original portfolio freeze")
    pins = collection["sources"]

    def raw(name):
        content = (directory / name).read_bytes()
        if sha256(content).hexdigest() != pins[name]["sha256"]:
            raise ValueError(f"Market archive changed: {name}")
        return content

    prices, dividends, splits = {}, defaultdict(list), defaultdict(list)
    for filename, sql in MARKET["dolt_requests"](formation):
        for row in MARKET["dolt_rows"](raw(filename), sql):
            symbol = row["act_symbol"]
            if filename.startswith("closes"):
                key = (symbol, row["date"])
                if key in prices or row["date"] not in sessions or not positive(row["close"]) or not positive(row["volume"]):
                    raise ValueError(f"Invalid or duplicate closing price: {key}")
                prices[key] = Decimal(row["close"])
            else:
                if not entry < row["ex_date"] <= exit_date or not positive(row["amount"]):
                    raise ValueError("Dividend archive returned an invalid event")
                dividends[symbol].append(row)
    split_file = archive / "operating-size-horizons-2020q2" / "split-vintage.csv"
    split_sha = digest(split_file)
    formation_registry = json.loads((RESEARCH / "operating-size-horizons-2020q2-registration.json").read_bytes())
    if split_sha != formation_registry["splitArchiveSha256"]:
        raise ValueError("Split archive differs from the registered revision")
    with split_file.open(newline="") as stream:
        for row in csv.DictReader(stream):
            if entry < row["ex_date"] <= exit_date and Decimal(row["to_factor"]) != Decimal(row["for_factor"]):
                splits[row["act_symbol"]].append(row["ex_date"])

    cta_receipt = RESEARCH / "pilots/spy-2020q2/cta-close-audit.json"
    cta_reference = json.loads(cta_receipt.read_bytes())["sessions"]
    cta_prices, cta_sources = {}, {}
    for day in sessions:
        path = archive / "public-cta-price-screen" / (day.replace("-", "") + ".csv.gz")
        replay = CTA["primary_participant_closes"](path, day)
        if replay["sourceSha256"] != cta_reference[day]["sha256"]:
            raise ValueError(f"Primary exchange file changed: {day}")
        cta_prices[day] = {ticker: Decimal(row["close"]) for ticker, row in replay["quotes"].items()}
        cta_sources[day] = {"url": cta_reference[day]["url"], "sha256": replay["sourceSha256"]}
    marks = defaultdict(set)
    for fund, cik in FUND_CIK.items():
        name = f"{fund}-terminal.xml"
        raw(name)
        for security, value in CTA["fund_marks"](directory / name, terminal, cik).items():
            marks[security].add(value)

    deals = defaultdict(list)
    for row in csv.DictReader(StringIO(raw("delisting-discovery.csv").decode("utf-8-sig"))):
        if row["cik"].isdigit() and entry <= row["closed"] <= exit_date:
            deals[(row["cik"].zfill(10), row["symbol"])].append(row["closed"])
    eligible = {row["issuerId"] for row in formation["securities"]}
    notices, index_sources = delisting_notices(archive / "edgar-delisting-indexes", entry, exit_date, eligible)
    notice_classes, filing_sources = classify_notices(notices, study / "form25", collect_form25)
    evidence = {}
    for row in formation["securities"]:
        security, symbol, issuer, size = (row[key] for key in ("securityId", "ticker", "issuerId", "size"))
        dolt = {day: prices.get((symbol, day)) for day in sessions}
        primary = {day: cta_prices[day].get(symbol) for day in sessions}
        conflict = any(dolt[day] is not None and primary[day] is not None and dolt[day] != primary[day] for day in sessions)
        start_close, end_close = (dolt[day] or primary[day] for day in (entry, exit_date))
        terminal_close = dolt[terminal] or primary[terminal]
        class_and_close = terminal_close is not None and marks[security] == {terminal_close.quantize(Decimal("0.01"))}
        has_notice, has_deal = bool(notices[issuer]), bool(deals[(issuer, symbol)])
        potential_common_exit = any(kind not in ("debt", "preferred-equity") for kind in notice_classes[issuer])
        dividend_rows = dividends[symbol]
        has_dividend_gap = any(not positive(row["close"]) or not positive(row["volume"]) for row in dividend_rows)
        has_split = bool(splits[symbol])
        both = start_close is not None and end_close is not None and not conflict
        status = "continuing-inputs-lead"
        tests = (
            (start_close is None, "missing-entry-close"),
            (conflict, "archived-close-disagreement"),
            (potential_common_exit or has_deal, "exit-notice-or-deal-lead"),
            (end_close is None, "missing-original-symbol-exit-close"),
            (not class_and_close, "unconfirmed-terminal-security-class"),
            (has_split, "split-share-basis-review"),
            (has_dividend_gap, "archived-dividend-close-gap"),
        )
        status = next((label for flagged, label in tests if flagged), status)
        evidence[security] = {
            "size": size, "status": status, "doltEntry": dolt[entry] is not None, "doltExit": dolt[exit_date] is not None,
            "ctaEntry": primary[entry] is not None, "ctaExit": primary[exit_date] is not None,
            "bothCloseLeads": both, "terminalClassAndClose": class_and_close,
            "secDelistingNotice": has_notice, "secPotentialCommonShareExit": potential_common_exit,
            "publishedDealLead": has_deal, "splitSignal": has_split,
            "archivedDividendLead": bool(dividend_rows), "archivedDividendCloseGap": has_dividend_gap,
            "continuingInputsLead": status == "continuing-inputs-lead",
        }
    coverage = {}
    for group in policy["grouping"]:
        rows = [row for row in evidence.values() if group == "combined" or row["size"] == group]
        coverage[group] = {"eligibleIssuers": len(rows), "dispositions": dict(sorted(Counter(row["status"] for row in rows).items())),
                           "availability": {field: sum(row[field] for row in rows) for field in rows[0] if isinstance(rows[0][field], bool)}}
    portfolios, paired = portfolio_coverage(formation, evidence)
    if positions_output is not None:
        positions = [{
            **{key: row[key] for key in ("securityId", "ticker", "issuerId", "size", "decisionPrice")},
            **evidence[row["securityId"]],
            "closes": {day: str(prices[row["ticker"], day]) for day in sessions if (row["ticker"], day) in prices},
            "cashLeads": dividends[row["ticker"]],
        } for row in formation["securities"]]
        with positions_output.open("x") as stream:
            json.dump({"schemaVersion": 1, "formationSha256": receipt["formationSha256"], "positions": positions},
                      stream, indent=2, sort_keys=True)
            stream.write("\n")
    return {"schemaVersion": 1, "mode": "historical-ranking-source-feasibility", "formationSha256": receipt["formationSha256"],
            "sourceSha256": {"marketCollection": digest(collection_path), "ctaReference": digest(cta_receipt), "splitScreen": split_sha},
            "holdingPeriod": {"entry": entry, "exit": exit_date}, "publicMarketSourceCount": len(pins),
            "delistingDiscovery": {"source": MARKET["DEAL_SOURCE"], "attribution": "https://www.quotelinks.com/delisted-stocks-report.html",
                                   "license": "CC BY 4.0", "usage": "Locate potential original transaction evidence"},
            "ctaSources": cta_sources, "secQuarterIndexes": index_sources,
            "secNoticeClasses": {"filings": len(filing_sources), "classCounts": dict(sorted(Counter(
                row["class"] for row in filing_sources.values()).items())),
                "filingIndexSha256": sha256(json.dumps(filing_sources, sort_keys=True).encode()).hexdigest()},
            "meaning": "Availability of leads before payoff qualification. Preserve every intended weight. Price presence, holding marks, split screens and notice absence do not verify a shareholder payoff.",
            "coverage": coverage, "portfolios": portfolios, "paired": paired}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--collect-form25", action="store_true")
    parser.add_argument("--positions-output", type=Path)
    args = parser.parse_args()
    print(json.dumps(screen(args.archive, args.collect_form25, args.positions_output), indent=2, sort_keys=True))
