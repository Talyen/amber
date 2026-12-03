"""Freeze a large-company price comparison from original SEC filings."""

import argparse
from collections import defaultdict
import csv
from datetime import date, datetime
import io
import json
import math
from pathlib import Path
import re
import runpy
import unicodedata
from xml.etree import ElementTree
from zipfile import ZipFile

from lxml import html

SCRIPTS = Path(__file__).resolve().parent
BROAD = runpy.run_path(str(SCRIPTS / "valuation-research-broad-operating.py"))
READ, HASH = BROAD["READ"], BROAD["HASH"]
FUND_MARKS = runpy.run_path(str(SCRIPTS / "valuation-research-cta-price-screen.py"))["fund_marks"]
STOP_WORDS = {"THE", "CO", "COMPANY", "CORP", "CORPORATION", "INC", "INCORPORATED", "HOLDING", "HOLDINGS",
              "GROUP", "NV", "PLC", "LTD", "LIMITED", "AND", "DE", "NEW", "COS", "COMPANIES"}


def checked(path, expected):
    raw = path.read_bytes()
    if HASH(raw) != expected:
        raise ValueError(f"Unexpected source digest for {path.name}")
    return raw


def company_name(raw):
    text = unicodedata.normalize("NFKD", raw.upper()).encode("ascii", "ignore").decode()
    words = re.findall(r"[A-Z0-9]+", text.replace("&", " AND "))
    while words and words[-1] in STOP_WORDS:
        words.pop()
    return "".join(words)


def filing_catalog(financials, rules):
    names, filings = defaultdict(set), defaultdict(list)
    for file, digest in rules["financialSources"].items():
        path = financials / file
        checked(path, digest)
        with ZipFile(path) as archive, archive.open("sub.txt") as stream:
            for filing in csv.DictReader(io.TextIOWrapper(stream, encoding="utf-8", errors="replace"), delimiter="\t"):
                if filing["form"] not in {"10-Q", "10-K", "10-Q/A", "10-K/A"} or not filing["accepted"]:
                    continue
                if datetime.fromisoformat(filing["accepted"]) >= datetime.fromisoformat(rules["decisionCutoffLocal"]):
                    continue
                day = datetime.strptime(filing["filed"], "%Y%m%d").date().isoformat()
                if day > rules["formation"]:
                    continue
                cik = filing["cik"].zfill(10)
                names[company_name(filing["name"])].add(cik)
                if filing["former"]:
                    names[company_name(filing["former"])].add(cik)
                filings[cik].append({"cik": cik, "accession": filing["adsh"], "form": filing["form"],
                                     "filed": day, "accepted": filing["accepted"],
                                     "periodEnd": datetime.strptime(filing["period"], "%Y%m%d").date().isoformat(),
                                     "name": filing["name"], "sic": int(filing["sic"] or 0)})
    return names, filings


def candidates(directory, financials, rules):
    day = rules["formation"]
    source = rules["formationFunds"]
    for name, spec in source.items():
        raw = checked(directory / name, spec["sha256"])
        if "series" in spec:
            assert ElementTree.fromstring(raw).findtext(".//{*}seriesId") == spec["series"]
    report_day = rules.get("formationFundReportDate", day)
    assert 0 <= (date.fromisoformat(report_day) - date.fromisoformat(day)).days <= 3
    first, second = [FUND_MARKS(directory / name, report_day, spec["cik"]) for name, spec in source.items()]
    spy = ElementTree.parse(directory / rules["primaryFund"])
    equity = []
    for holding in spy.findall(".//{*}invstOrSec"):
        node = holding.find("{*}identifiers/{*}isin")
        if node is None or (sid := "ISIN:" + node.get("value")) not in first:
            continue
        equity.append({"name": holding.findtext("{*}name"), "securityId": sid,
                       "fundValue": float(holding.findtext("{*}valUSD")), "formationClose": float(first[sid])})
    equity.sort(key=lambda row: (-row["fundValue"], row["securityId"]))
    names, filings = filing_catalog(financials, rules)
    identity = rules.get("priorIdentity")
    identities = {}
    if identity:
        prior = json.loads(checked(directory / identity["file"], identity["sha256"]))
        assert prior["formation"] == day
        identities = {r["securityId"]: r for r in (prior["eligible"] if "eligible" in prior else prior["included"])}
    retained, excluded = {}, []
    for row in equity[:rules["holdingsLimit"]]:
        sid, label = row["securityId"], company_name(row["name"])
        matches = names[label]
        if not float(second.get(sid) or 0) == row["formationClose"]:
            excluded.append(row | {"reason": "fund-price-disagreement"})
            continue
        issuer = None
        if len(matches) == 1:
            issuer, = matches
        elif (known := identities.get(sid)) and known["formationClose"] == row["formationClose"]:
            issuer = known["issuerId"]
        if issuer is None or issuer not in filings:
            excluded.append(row | {"reason": "unresolved-filing-identity"})
            continue
        if issuer in retained:
            excluded.append(row | {"reason": "smaller-listed-class", "issuerId": issuer})
            continue
        ordered = sorted(filings[issuer], key=lambda f: (f["periodEnd"], f["accepted"]), reverse=True)
        current = ordered[0]
        years = list({f["periodEnd"]: f for f in reversed(ordered) if f["form"] in {"10-K", "10-K/A"}}.values())
        years.sort(key=lambda f: f["periodEnd"], reverse=True)
        if (not current["sic"] or 6000 <= current["sic"] < 7000 or current["form"].endswith("/A")
                or any(f["form"].endswith("/A") and f["periodEnd"] == current["periodEnd"] for f in ordered)):
            excluded.append(row | {"reason": "nonoperating-or-amended-source", "issuerId": issuer, "sic": current["sic"]})
            continue
        retained[issuer] = row | {"issuerId": issuer, "filing": current, "years": years[:3]}
    return list(retained.values()), excluded


def add_disclosed_facts(directory, raw, rules):
    sources = {}
    for spec in rules.get("supplementalFacts", []):
        source = checked(directory / spec["file"], spec["sha256"])
        assert spec["published"] <= rules["formation"]
        tree = html.fromstring(source)
        for cell in spec["facts"]:
            rows = tree.xpath("//tr[td[normalize-space(.)=$title]]", title=cell["label"])
            line, = rows
            values = [x.text_content().strip() for x in line.xpath("td")
                      if re.fullmatch(r"[\d,]+", x.text_content().strip())]
            assert len(values) == cell["columns"]
            for selection in cell["periods"]:
                value = int(values[selection["column"]].replace(",", "")) * cell["unitMultiplier"]
                raw["facts"][spec["accession"]].append([cell["tag"], selection["month"], cell["qtrs"], value])
        sources[spec["accession"]] = {"url": spec["url"], "sha256": spec["sha256"]}
    return sources


def formation_splits(directory, registration, formation):
    by_class = defaultdict(list)
    seen = set()
    for spec in registration.get("preFormationSplits", []):
        session = date.fromisoformat(spec["session"])
        ratio = spec["newPerOld"]
        key = (spec["issuerId"], spec["securityId"])
        assert date.fromisoformat(spec["published"]) <= session <= date.fromisoformat(formation)
        assert type(ratio) is int and ratio >= 2 and (key, session) not in seen
        source = checked(directory / spec["file"], spec["sha256"])
        tree = html.fromstring(source)
        body = " ".join(" ".join(tree.xpath("//body//text()")).split()).casefold()
        day = f"{session:%B} {session.day}, {session.year}".casefold()
        assert spec["issuerName"].casefold() in body and day in body
        assert re.search(rf"\b{ratio}(?:-for-| for )1\b", body), spec["file"]
        seen.add((key, session))
        by_class[key].append(spec)
    return by_class


def share_factor(row, splits):
    # The original filing's per-share figures predate any later split.
    # A same-day filing needs independent share-basis evidence.
    filing_day = row["filing"]["filed"]
    events = splits.get((row["issuerId"], row["securityId"]), [])
    if any(filing_day == event["session"] for event in events):
        raise ValueError(f"Ambiguous same-day filing and split for {row['securityId']}")
    return math.prod(event["newPerOld"] for event in events if filing_day < event["session"])


def shares_and_annuals(row, raw, formation):
    filing = row["filing"]
    facts = raw["facts"].get(filing["accession"], [])
    cover_shares = [(period, v) for tag, period, _, v in facts
                    if tag == "EntityCommonStockSharesOutstanding" and v > 0 and period <= formation.replace("-", "")]
    newest = max((period for period, _ in cover_shares), default=None)
    cover = {v for period, v in cover_shares if period == newest}
    period = BROAD["sec_month"](date.fromisoformat(filing["periodEnd"]))
    quarter_count = 1 if filing["form"] == "10-Q" else 4
    diluted = {v for tag, end, qtrs, v in facts if tag == "WeightedAverageNumberOfDilutedSharesOutstanding"
               and end == period and qtrs == quarter_count and v > 0}
    if len(cover) == 1:
        shares, = cover
        share_basis = "original-filing-cover-count"
    elif len(diluted) == 1:
        shares, = diluted
        share_basis = "original-period-diluted-share-average"
    else:
        return None, None, []
    annual = []
    for year in row["years"]:
        if year["form"] != "10-K":
            continue
        op = {v for tag, period, qtrs, v in raw["facts"].get(year["accession"], [])
              if tag == "OperatingIncomeLoss" and qtrs == 4
              and period == BROAD["sec_month"](date.fromisoformat(year["periodEnd"]))}
        if len(op) == 1:
            value, = op
            annual.append({"operatingIncome": value / 1e6, "accession": year["accession"], "periodEnd": year["periodEnd"]})
    return shares, share_basis, list(reversed(annual))


def extract(formation, financials, registration):
    rules = READ(registration)
    BROAD["registration"]()
    rows, excluded = candidates(formation, financials, rules)
    return extract_candidates(formation, financials, registration, rules, rows, excluded)


def extract_candidates(formation, financials, registration, rules, rows, excluded, *, additional_shares=None):
    current = rules["formation"]
    filings = [{"filing": filing} for row in rows for filing in [row["filing"], *row["years"]]]
    raw = BROAD["extract"]({current: filings}, financials, rules, include_cover_facts=True)
    for accession, facts in (additional_shares or {}).items():
        assert accession in raw["filings"]
        raw["facts"].setdefault(accession, []).extend(facts)
    sources = add_disclosed_facts(formation, raw, rules)
    splits = formation_splits(formation, rules, current)
    prepared = []
    for row in rows:
        shares, share_basis, annual = shares_and_annuals(row, raw, current)
        if shares is None:
            excluded.append(row | {"reason": "unverified-formation-share-count"})
            continue
        factor = share_factor(row, splits)
        cap = row["formationClose"] * shares * factor
        if cap < rules["minimumMarketCap"]:
            excluded.append(row | {"reason": "below-capitalization-threshold", "marketCap": cap})
            continue
        # Use the original security identity as the display key until a chart symbol is
        # independently joined for the outcome side.
        prepared.append(row | {"ticker": row["securityId"], "price": row["formationClose"], "weight": cap,
                               "marketCap": cap, "formationShareFactor": factor, "sizeBasis": share_basis, "annuals": annual})
    return raw | {"registrationSha256": HASH(registration.read_bytes()), "inputRows": {current: prepared},
                  "supplementalSources": sources, "excluded": excluded}


def add_market_and_capped_forecasts(rows, rules, market_file):
    spec = rules.get("marketScenario")
    market = json.loads(checked(market_file, spec["sha256"]))["cohorts"][rules["formation"]]["market"] if spec else None
    capped = runpy.run_path(str(SCRIPTS / "valuation-research-capped-combination-transfer.py"))
    parameters = json.loads(checked(capped["REGISTER"], rules["cappedModelRegistrationSha256"]))["candidates"]
    for row in rows:
        for horizon, base in row.get("forecasts", {}).items():
            if base[BROAD["GARP"]] is None:
                continue
            h = int(horizon)
            original = capped["prepared"](row, h, parameters)["forecasts"][horizon]
            base.update({name: original[name] for name in parameters})
            if market:
                factor = market["multipliers"][horizon]
                base.update({"marketAdjustedFixed8": original["fixed8"] * factor,
                             "marketAdjustedLead": original[BROAD["LEAD"]] * factor,
                             "marketAdjustedCappedEqual": original["equalBlendCappedAt40Pct"] * factor})
    return market


def forecast(prepared_file, registration, market_file=None):
    rules = READ(registration)
    BROAD["registration"]()
    prepared = READ(prepared_file)
    assert prepared["registrationSha256"] == HASH(registration.read_bytes())
    day = rules["formation"]
    cohorts = BROAD["forecast_cohorts"](prepared, rules)
    by_security = {r["securityId"]: r for r in prepared["inputRows"][day]}
    rows = [row | {field: by_security[row["securityId"]][field] for field in ("name", "sizeBasis")}
            for row in cohorts[day]]
    result = {"role": rules["role"], "registrationSha256": prepared["registrationSha256"],
              "formation": day, "terminal": rules["terminal"], "inputSha256": HASH(prepared_file.read_bytes()),
              "rows": rows, "excluded": prepared["excluded"]}
    if "marketScenario" in rules and market_file is None:
        raise ValueError("Supply the registered market valuation forecast.")
    if "cappedModelRegistrationSha256" in rules:
        market = add_market_and_capped_forecasts(rows, rules, market_file)
        if market:
            result["marketScenario"] = market
    return result


def health_coverage(forecasts, research, rules, corrected_weights):
    result = {}
    for cohort, receipt in rules["coverageReceipts"].items():
        pin = READ(research / receipt)["objects"]["forecast.json"]
        forecast = json.loads(checked(forecasts / cohort / "forecast.json", pin))
        day = forecast["formation"]
        weights = corrected_weights if day == rules["formation"] else {}
        eligible = [(row, weights.get(row["securityId"], row["weight"])) for row in forecast["rows"]
                    if row["eligibleBeforeHealthScreen"] and
                    weights.get(row["securityId"], row["weight"]) >= rules["coverageMinimumCapitalization"]]
        total = sum(weight for _, weight in eligible)
        included = [(row, weight) for row, weight in eligible if row["health"]["pass"]]
        missing = sorted(((row, weight) for row, weight in eligible if row["health"]["status"] == "incomplete-verified-debt"),
                         key=lambda item: (-item[1], item[0]["securityId"]))
        result[day] = {"otherwiseEligible": len(eligible), "healthy": len(included),
                       "healthyCapitalShare": sum(weight for _, weight in included) / total,
                       "missingVerifiedDebt": len(missing),
                       "missingVerifiedDebtCapitalShare": sum(weight for _, weight in missing) / total,
                       "largestMissing": [{"issuerId": row["issuerId"], "name": row["name"], "marketCap": weight}
                                          for row, weight in missing[:3]]}
    return result


def audit_splits(prepared, registration, sources, forecasts):
    rules = READ(registration)
    raw = json.loads(checked(prepared, rules["preparedSha256"]))
    day = rules["formation"]
    rows = raw["inputRows"][day]
    splits = formation_splits(sources, rules, day)
    assert splits.keys() <= {(row["issuerId"], row["securityId"]) for row in rows}
    corrections = []
    for row in rows:
        factor = share_factor(row, splits)
        if factor == 1:
            continue
        shares, basis, _ = shares_and_annuals(row, raw, day)
        assert row["formationShareFactor"] == 1 and row["marketCap"] == row["weight"] == row["price"] * shares
        corrections.append({"issuerId": row["issuerId"], "securityId": row["securityId"], "price": row["price"],
                            "filing": row["filing"]["accession"], "shares": shares, "shareBasis": basis,
                            "splitFactor": factor, "correctedShares": shares * factor,
                            "originalCapitalization": row["marketCap"],
                            "correctedCapitalization": row["price"] * shares * factor})
    changes = {row["securityId"]: row["correctedCapitalization"] for row in corrections}
    return {"formation": day, "registrationSha256": HASH(registration.read_bytes()),
            "splitCandidates": len(rows), "corrections": corrections,
            "healthCoverage": health_coverage(forecasts, registration.parent, rules, changes)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registration", type=Path)
    modes = parser.add_subparsers(dest="mode", required=True)
    command = modes.add_parser("extract")
    command.add_argument("formation", type=Path)
    command.add_argument("financials", type=Path)
    command = modes.add_parser("freeze")
    command.add_argument("prepared", type=Path)
    command.add_argument("--market", type=Path, help="registered market valuation forecast")
    command = modes.add_parser("audit-splits")
    command.add_argument("prepared", type=Path)
    command.add_argument("sources", type=Path)
    command.add_argument("forecasts", type=Path)
    args = parser.parse_args()
    if args.mode == "extract":
        report = extract(args.formation, args.financials, args.registration)
    elif args.mode == "audit-splits":
        report = audit_splits(args.prepared, args.registration, args.sources, args.forecasts)
    else:
        report = forecast(args.prepared, args.registration, args.market)
    print(json.dumps(report, indent=2, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
