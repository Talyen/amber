"""Corroborate frozen June 2020 security classes with broad public fund filings."""

import argparse
from collections import Counter
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
from math import fsum
from pathlib import Path
import runpy
from xml.etree import ElementTree


HERE = Path(__file__).parent
MARKET = runpy.run_path(str(HERE / "valuation-research-historical-market-sources.py"))
CONTINUING = runpy.run_path(str(HERE / "valuation-research-historical-nasdaq.py"))
CTA = runpy.run_path(str(HERE / "valuation-research-cta-price-screen.py"))
FILINGS = runpy.run_path(str(HERE / "valuation-research-public-dividend-filings.py"))
CHART = runpy.run_path(str(HERE / "valuation-research-historical-chart.py"))
NO_CASH = runpy.run_path(str(HERE / "valuation-research-historical-no-cash-filings.py"))
SEC_ARCHIVE = "https://www.sec.gov/Archives/edgar/data/"
INDEXES = {
    "VTI": ("0000036405", "S000002848", "000175272420179644", "000003640525000128"),
    "IWV": ("0001100663", "S000004341", "000175272420176950", "000175272425205080"),
}
KLIC_SOURCES = {
    "klic-formation-a": ("0001413032", "S000019852", "000114554920049878"),
    "klic-formation-b": ("0000067160", "S000011478", "000139834420016890"),
}
XPER_MERGER = SEC_ARCHIVE + "1803696/000119312520156658/d933307d8k12b.htm"
XPER_SEPARATION = SEC_ARCHIVE + "1788999/000119312522258604/d346290d8k.htm"


def fund(reader, key, date, cik, series, accession):
    url = f"{SEC_ARCHIVE}{int(cik)}/{accession}/primary_doc.xml"
    raw = reader.read(key, url)
    if raw is None or ElementTree.fromstring(raw).findtext(".//{*}seriesId") != series:
        raise ValueError(f"Missing or wrong N-PORT series for {key} at {date}")
    return CTA["fund_marks"](BytesIO(raw), date, cik)


def funds(reader, decision, terminal):
    formation_marks, terminal_marks = {}, {}
    for ticker, (cik, series, at_formation, at_terminal) in INDEXES.items():
        for accession, date, marks, suffix in (
                (at_formation, decision, formation_marks, "-formation"), (at_terminal, terminal, terminal_marks, "")):
            marks[ticker] = fund(reader, ticker.lower() + suffix, date, cik, series, accession)
    return formation_marks, terminal_marks


def confirmed_xper_replacement(reader, row, at_formation, at_terminal):
    parent, remain, child = "ISIN:US98390M1036", "ISIN:US00676P1075", "ISIN:US98423J1016"
    if row["securityId"] != "ISIN:US98421B1008" or row["issuerId"] != "0001690666":
        raise ValueError("The reviewed pre-merger class differs from the frozen XPER position")
    decision_close = Decimal(str(row["decisionPrice"])).quantize(Decimal("0.01"))
    if not all(marks.get(parent) == decision_close and row["securityId"] not in marks for marks in at_formation.values()):
        raise ValueError("Same-date fund marks do not confirm the XPER formation substitution")
    for key, url, fragments in (
            ("xper-merger", XPER_MERGER, ("on june 1, 2020", "each share of common stock", "was converted into the right to receive one")),
            ("xper-separation", XPER_SEPARATION, ("on october 1, 2022", "received four shares of xperi inc. common stock for every ten"))):
        raw = reader.read(key, url)
        if raw is None:
            raise ValueError(f"Missing issuer evidence for {key}")
        parser = FILINGS["Paragraphs"]()
        parser.feed(raw.decode("utf8"))
        parser.close()
        parser.flush()
        text = " ".join(parser.paragraphs).lower()
        if not all(fragment in text for fragment in fragments):
            raise ValueError(f"Issuer filing does not corroborate the recorded action for {key}")
    if not all({remain, child} <= marks.keys() for marks in at_terminal.values()):
        raise ValueError("Both successor classes must be present in the terminal filings")
    return {"tickerAtFormation": row["ticker"], "frozenSecurityId": row["securityId"], "frozenIssuerId": row["issuerId"],
            "formedAfterMergerSecurityId": parent, "formedAfterMergerIssuerId": "0001803696", "mergerEffective": "2020-06-01",
            "separationEffective": "2022-10-01", "retainedParentSecurityId": remain, "distributedChildSecurityId": child,
            "childSharesPerParent": 0.4, "payoffDisposition": "unresolved; preserve original frozen weight"}


def terminal_price_screen(study, positions, matched, window, collect):
    first, mark, last = (window[key] for key in ("first", "terminalMark", "last"))
    directory = study / "public-chart-terminal-classes"
    candidates = sorted((row for row in positions if row["securityId"] in matched and row["bothCloseLeads"]),
                        key=lambda row: row["ticker"])
    requests = list(CHART["requests"](candidates, first, last))
    if collect:
        CONTINUING["collect_sources"](directory, requests, {"User-Agent": "Mozilla/5.0", "Accept": "application/json"}, interval=0.5)
    sec_dir = study / "public-chart-terminal-sec"
    sec_dir.mkdir(exist_ok=True)
    filings = FILINGS["Sources"](sec_dir, "collect" if collect else "replay")
    counts, sources, verified = Counter(), [], []
    for row, request in zip(candidates, requests):
        pin, raw = CONTINUING["read_record"](directory, *request)
        sources.append(pin)
        counts[pin["availability"]] += 1
        chart = json.loads(raw) if raw else None
        result = CHART["screen"](row, chart, first, mark, last) if chart else None
        if result and result["entryMatches"] and result["exitAndTerminalMatch"]:
            counts["entryAndExitAndTerminalAgree"] += 1
            if result["cashInventoryMatches"]:
                counts["publicCashInventoriesAgree"] += 1
                if not row["cashLeads"]:
                    counts["noCashEventsInPublicSeries"] += 1
                    if any(chart["chart"]["result"][0].get("events", {}).values()):
                        continue
                    issuer = NO_CASH["inspect_no_cash"](row, filings, first, last)
                    counts[issuer["status"]] += 1
                    if (issuer["status"] == "issuer-confirms-no-cash" and not issuer["potentialStockActionFilingCount"]
                            and not issuer["missingSubmissionsShards"]):
                        verified.append({**{key: row[key] for key in ("securityId", "issuerId", "ticker", "size")},
                                         "status": "corroborated-no-cash-continuation", "independentlyMatchedEntry": True,
                                         "nominalEndpointMatch": True, "bothCashInventoriesAgree": True, "cashEventsInDolt": 0,
                                         "filingSource": issuer["source"], "chartSourceSha256": pin["sha256"],
                                         "entryClose": float(row["closes"][first]), "exitClose": float(row["closes"][last])})
                elif result["allCashClosesMatch"]:
                    counts["allCashEventsAndReinvestmentClosesAgree"] += 1
    counts["verifiedNoCashPayoffs"] = len(verified)
    return {"requested": len(candidates), "results": dict(counts),
            "sourceInventorySha256": sha256(json.dumps(sources, sort_keys=True).encode()).hexdigest()}, verified, filings.receipts


def run(archive, collect, evidence_output=None):
    freeze, formation = MARKET["freeze"](archive)
    study, registration, registry, positions, _ = CONTINUING["read_study"](archive)
    if registry["formationSha256"] != freeze["formationSha256"]:
        raise ValueError("The fund comparison requires the original position roster")
    source_dir = study / "terminal-funds"
    source_dir.mkdir(exist_ok=True)
    reader = FILINGS["Sources"](source_dir, "collect" if collect else "replay")
    decision, terminal = formation["policy"]["decisionAt"][:10], registry["window"]["terminalMark"]
    at_formation, at_terminal = funds(reader, decision, terminal)
    supplemental = {name: fund(reader, name, decision, *values) for name, values in KLIC_SOURCES.items()}
    counts = {size: Counter() for size in formation["policy"]["grouping"] if size != "combined"}
    formation_issues, additional_terminal = {}, {}
    extra_formation_matches = []
    for row in positions:
        security = row["securityId"]
        checked = {name: str(marks[security]) for name, marks in at_formation.items() if security in marks}
        price = Decimal(str(row["decisionPrice"])).quantize(Decimal("0.01"))
        if not checked and row["ticker"] == "KLIC":
            checked = {name: str(marks[security]) for name, marks in supplemental.items() if security in marks}
            if set(map(Decimal, checked.values())) == {price} and len(checked) == len(supplemental):
                extra_formation_matches.append({"ticker": row["ticker"], "securityId": security, "filedMarks": checked})
        status = "exact-class-and-mark" if checked and set(map(Decimal, checked.values())) == {price} else (
            "formation-mark-disagrees" if checked else "exact-class-absent-from-both-filings")
        counts[row["size"]][status] += 1
        if status != "exact-class-and-mark":
            formation_issues[security] = {"ticker": row["ticker"], "securityId": security, "classification": status,
                                          "frozenDecisionClose": str(price), "filedMarks": checked}
        mark = row["closes"].get(terminal)
        witnesses = {name: marks[security] for name, marks in at_terminal.items() if security in marks}
        if (row["status"] == "unconfirmed-terminal-security-class" and mark and witnesses
                and set(witnesses.values()) == {Decimal(mark).quantize(Decimal("0.01"))}):
            counts[row["size"]]["new-exact-terminal-class-and-mark"] += 1
            additional_terminal[security] = {"ticker": row["ticker"], "terminalMark": mark, "funds": sorted(witnesses)}
    xper = confirmed_xper_replacement(reader, next(row for row in positions if row["ticker"] == "XPER"), at_formation, at_terminal)
    all_portfolios = {**formation["portfolios"], **{f"{name}-rank-weighted": portfolio
                                                 for name, portfolio in formation["rankWeights"].items()}}
    exposed = {name: {
        "confirmedFormationClassConflictWeight": fsum(row["weight"] for row in portfolio["intended"]
                                                      if row["securityId"] == xper["frozenSecurityId"]),
        "weightWithNewTerminalClassEvidence": fsum(row["weight"] for row in portfolio["intended"]
                                                   if row["securityId"] in additional_terminal),
    } for name, portfolio in all_portfolios.items()}
    scan, verified, filing_sources = terminal_price_screen(study, positions, additional_terminal, registry["window"], collect)
    evidence = (json.dumps({"formationSha256": freeze["formationSha256"], "registrationSha256": registration,
                            "window": registry["window"], "sourceInventorySha256": scan["sourceInventorySha256"],
                            "filingSources": filing_sources, "rows": verified}, indent=2, sort_keys=True) + "\n").encode()
    if evidence_output is not None:
        with evidence_output.open("xb") as stream:
            stream.write(evidence)
    return {"schemaVersion": 1, "formationSha256": freeze["formationSha256"], "registrationSha256": registration,
            "decisionDate": decision, "terminalDate": terminal, "formationIssues": list(formation_issues.values()),
            "supplementalFormationMatches": extra_formation_matches,
            "knownFormationClassConflict": xper, "coverageBySize": {size: dict(counts[size]) for size in counts},
            "additionalTerminalMatches": additional_terminal, "originalPortfolioWeight": exposed,
            "terminalPriceScreen": scan, "terminalPayoffEvidenceSha256": sha256(evidence).hexdigest(),
            "publicSources": reader.receipts}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--collect", action="store_true")
    parser.add_argument("--evidence-output", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.archive, args.collect, args.evidence_output), indent=2, sort_keys=True))
