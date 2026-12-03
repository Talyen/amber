"""Replay frozen operating-company valuation rules across September 2005–2010."""

import argparse
from collections import Counter
from datetime import date
import gzip
import json
import math
from pathlib import Path
import re
import runpy
from zipfile import ZipFile

from lxml import html


HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-september-2005-registration.json"
OLDER = runpy.run_path(str(HERE / "valuation-research-december-2000-seven-year.py"))
FORM, LEGACY, POWER, READ, HASH = (OLDER[key] for key in ("FORM", "LEGACY", "POWER", "READ", "HASH"))
SHARES = runpy.run_path(str(HERE / "valuation-research-seven-year-diluted-shares.py"))
ECONOMICS = runpy.run_path(str(HERE / "valuation-research-business-economics.py"))
CAPS = runpy.run_path(str(HERE / "valuation-research-capped-combination-transfer.py"))


def contemporaneous_key(name):
    stripped = name.casefold().replace("’", "'").replace("&", " and ")
    stripped = re.sub(r"\((?:the|[a-z]|[a-z0-9, ]{1,8})\)|\bthe\b", " ", stripped)
    stripped = re.sub(r"\b(?:incorporated|inc|corp(?:oration)?|companies|company|co|limited|ltd|holdings|holding|group|"
                      r"class a|class b|de|new|md|nv|plc)\b", " ", stripped)
    return re.sub(r"[^a-z0-9]", "", stripped)


def holding_description(name):
    return bool(name) and not re.match(r"^(?:\(|\d[\d,.]*\s|cost[:\s]|total (?:common|short|invest|portfolio))", name, re.I)


def holdings(raw, header, scope, scale):
    result = []
    for table in html.fromstring(raw).xpath("//table[not(.//table)]"):
        before = table.xpath("preceding::*[self::font or self::p][1]")
        if not before:
            continue
        previous = " ".join(before[0].text_content().split())
        if header not in previous or scope not in previous:
            continue
        for tr in table.xpath("./tr|./tbody/tr"):
            cells = (" ".join(cell.text_content().split()) for cell in tr.xpath("./td|./th"))
            cells = [cell for cell in cells if cell not in ("", "$")]
            if len(cells) != 3 or not all(re.fullmatch(r"\$?[\d,]+", value) for value in cells[1:]):
                continue
            name = cells[0].strip().strip(" *^")
            if not holding_description(name):
                continue
            shares, value = (int(x.replace(",", "").replace("$", "")) for x in cells[1:])
            if shares and value:
                result.append((name, shares, value * scale))
    assert 450 <= len(result) <= 515, (header, len(result))
    return result


def unique_marks(rows):
    names = {}
    for name, shares, value in rows:
        key = contemporaneous_key(name)
        quote = LEGACY["fund_price"](shares, value)
        names[key] = quote if key not in names else None
    return names


def filings(directory, day, files):
    result = {}
    for name in files:
        with ZipFile(directory / name) as packet:
            lines = packet.read("master.idx").decode("latin-1").splitlines()
        for line in lines:
            if line.count("|") != 4:
                continue
            cik, name, form, filed, path = line.split("|")
            if form in {"10-Q", "10-K"} and filed < day:
                cik = cik.zfill(10)
                result[cik] = max(result.get(cik, ("",)), (filed, name, form, "https://www.sec.gov/Archives/" + path))
    return result


def years_in_statement(rows, end_year):
    for cells in rows[:12]:
        dates = re.sub(r"\b\d{1,2}/\d{1,2}/(0\d)(?!\d)", r"20\1", " ".join(cells))
        years = [int(x) for x in re.findall(r"(?<!\d)20\d{2}(?!\d)", dates)]
        if end_year in years and end_year - 1 in years:
            return years
    return []


def same_share_basis(path, tag, table, end_year, net_income):
    submission = gzip.decompress(path.read_bytes()).decode("latin-1")
    cover = SHARES["cover_counts"](submission)
    forms = [doc.split("<TEXT>", 1)[1].split("</TEXT>", 1)[0]
             for doc in re.findall(r"(?is)<document>(.*?)</document>", submission)
             if re.search(r"<TYPE>" + re.escape(tag) + r"\s", doc)]
    tables_by_document = [list(LEGACY["tables"](form)) for form in forms]
    with_statement = [tables for tables in tables_by_document if any(index == table for index, _, _ in tables)]
    if len(with_statement) != 1:
        return None
    tables, = with_statement
    main = next(rows for index, _, rows in tables if table == index)
    eps = SHARES["denominators"](main, years_in_statement(main, end_year), end_year)[1]
    valid = {}
    for index, _, rows in tables:
        years = years_in_statement(rows, end_year)
        if not years:
            continue
        candidates, _ = SHARES["denominators"](rows, years, end_year)
        for values in candidates:
            for scale in (1, 1000, 1_000_000):
                pair = tuple(value * scale for value in values)
                if not 1e6 <= min(pair) <= max(pair) <= 50e9:
                    continue
                confirms_cover = index == table and sum(2 / 3 <= pair[0] / n <= 1.5 for n in cover) == 1
                confirms_eps = any(all(abs(n / q - e) <= max(0.011, abs(n / q) * 0.015)
                                       for n, q, e in zip(net_income, pair, estimate, strict=True)) for estimate in eps)
                if confirms_cover or confirms_eps:
                    valid[pair] = min(index, valid.get(pair, index))
    if len(valid) != 1:
        return None
    ((current, prior), source_table), = valid.items()
    return {"current": current, "prior": prior, "logShareGrowth": math.log(current / prior), "sourceTable": source_table}


def prepare_company(directory, setup, name, key, mark, finding, chosen, source_filings, settings):
    start = setup["formation"]
    cid = chosen["cik"]
    assert tuple(chosen[k] for k in ("filed", "name", "form", "url")) == source_filings[cid]
    path = directory / "filings" / f"{cid}.txt.gz"
    sic, end, accepted, checked, digest = LEGACY["checked_filing"](
        path, chosen, start, allow_prior_filed_date=setup.get("allowPriorFiledDateWhenAcceptanceMissing", False))
    assert digest == chosen["sha256"] and (accepted is None or accepted < start.replace("-", "") + "000000")
    route, = LEGACY["EARLIER"]["route_companies"]([{"sic": sic, "businessFacts": {}}])
    finding |= {"issuerId": cid, "sic": sic, "filing": chosen | {"acceptedEastern": accepted, "end": end.isoformat()}}
    if route["route"] != "operating" or cid in setup["outsideOperatingScope"]:
        reason = "outside-operating-scope"
    elif (date.fromisoformat(start) - end).days > setup["maximumStatementAgeDays"]:
        reason = "stale-filing"
    elif checked is None or "operatingIncome" not in checked[-1]:
        reason = "comparable-operating-statement-unavailable"
    else:
        kind, table, evidence = checked
        revenue, earnings, net = (evidence[k][0] for k in ("revenue", "operatingIncome", "netIncome"))
        share_info = same_share_basis(path, kind, table, end.year, net)
        if not share_info:
            reason = "diluted-share-denominator-unverified"
        elif min(earnings) <= 0 or net[0] <= 0:
            reason = "nonpositive-comparable-earnings"
        else:
            ends = end, end.replace(year=end.year - 1)
            months = 12 if chosen["form"] == "10-K" else 3
            facts = {term: {**LEGACY["period"](ends[i], months), "revenue": revenue[i], "operatingIncome": earnings[i]}
                     for i, term in enumerate(("current", "prior"))}
            return {**finding, "ticker": name, "price": float(mark), "securityId": f"original:{cid}:{key}",
                    "shareEvidence": share_info, "facts": facts, "signals": POWER["signals"](facts, settings),
                    "growing": revenue[0] > revenue[1]}, None
    return None, finding | {"reason": reason}


def prepare_forecasts(start, candidates, excluded):
    _, lead = FORM["forecast_operators"](candidates, start, use_comparable_shares=True)
    sources = {row["issuerId"]: row for row in lead}
    cash = {row["issuerId"]: {str(h): {"normalizedOwnerCash": None} for h in (3, 5, 7)} for row in lead}
    valuation = ECONOMICS["forecast_formation"](start, lead, sources, cash, {}, READ(ECONOMICS["REGISTER"]))
    selected = []
    cap_recipe = READ(CAPS["REGISTER"])["candidates"]
    for row in valuation["rows"]:
        if not row["growing"] or row["forecasts"]["5"]["growthAtReasonablePrice"] is None:
            excluded.append({k: row[k] for k in ("issuerId", "name", "weight", "filing")} | {"reason": "no-comparable-sales-growth"})
            continue
        selected.append({key: row[key] for key in ("issuerId", "securityId", "name", "weight", "price", "filing", "facts", "shareEvidence")} |
                        {"forecasts": {str(h): CAPS["prepared"](row, h, cap_recipe)["forecasts"][str(h)] for h in (3, 5, 7)}})
    return selected, len(valuation["rows"])


def freeze(directory):
    setup = READ(REGISTER)
    start = setup["formation"]
    for name, pin in setup["formationFiles"].items():
        assert HASH((directory / name).read_bytes()) == pin["sha256"], name
    for name, pin in setup["modelFiles"].items():
        assert HASH((RESEARCH / name).read_bytes()) == pin, name
    positions = holdings((directory / "spy-2005.htm").read_bytes(), "SPDR Trust Series 1Schedule of Investments",
                         "September 30, 2005", 1)
    vanguard = unique_marks(holdings((directory / "vanguard-2005.htm").read_bytes(), "Vanguard 500 Index Fund Schedule of Investments",
                                    "September 30, 2005", 1000))
    roster = READ(directory / "roster.json")
    ranked = sorted(positions, key=lambda entry: -entry[2])[:setup["rosterSize"]]
    source_filings = filings(directory, start, setup["filingIndexes"])
    candidates, excluded = [], []
    settings = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    for (name, shares, value), candidate in zip(ranked, roster, strict=True):
        assert (name, shares, value) == tuple(candidate[k] for k in ("name", "shares", "value"))
        chosen = candidate["filing"]
        mark = LEGACY["fund_price"](shares, value)
        finding = {"name": name, "weight": value, "formationClose": float(mark)}
        key = contemporaneous_key(name)
        alternate = setup["formationClassAliases"].get(key, key)
        if mark != vanguard.get(alternate):
            reason = "two-fund-share-mark-unconfirmed"
        elif not chosen or "sha256" not in chosen:
            reason = "original-filing-unavailable"
        else:
            candidate_row, exclusion = prepare_company(directory, setup, name, key, mark, finding, chosen,
                                                       source_filings, settings)
            if candidate_row is not None:
                candidates.append(candidate_row)
            else:
                excluded.append(exclusion)
            continue
        excluded.append(finding | {"reason": reason})
    selected, peer_count = prepare_forecasts(start, candidates, excluded)
    return {"formation": start, "terminal": setup["terminal"], "registrationSha256": HASH(REGISTER.read_bytes()),
            "positionCount": len(positions), "peerCount": peer_count, "included": selected, "excluded": excluded}


def terminal_positions(raw, count, scale, header):
    doc = html.fromstring(raw)
    tables = doc.xpath("//table[not(.//table)]")[:count]
    opening = " ".join(tables[0].text_content().split())[:900]
    preceding = " ".join(" ".join(tables[0].xpath("preceding::text()")).split())
    assert header.casefold() in (preceding[-2500:] + opening).casefold()
    assert "September 30, 2010" in preceding[-2500:] + opening
    positions = []
    for table in tables:
        for row in table.xpath("./tr|./tbody/tr"):
            cells = (" ".join(c.text_content().split()) for c in row.xpath("./td|./th"))
            cells = [c for c in cells if c not in {"", "$", "*", "^", "*,^"}]
            if len(cells) != 3 or not all(re.fullmatch(r"\$?[\d,]+", v) for v in cells[1:]):
                continue
            name = cells[0].strip(" *^")
            if not holding_description(name):
                continue
            shares, value = (int(v.replace(",", "").replace("$", "")) for v in cells[1:])
            if shares and value:
                positions.append((name, shares, value * scale))
    assert 475 <= len(positions) <= 515, len(positions)
    return unique_marks(positions)


def class_removals(directory, sources, cik, start, end):
    name = f"CIK{cik}.json.gz"
    archive = json.loads(gzip.decompress((directory / name).read_bytes()))
    assert archive["cik"] == cik
    assert sources[name]["url"] == f"https://data.sec.gov/submissions/CIK{cik}.json"
    tables = [archive["filings"]["recent"]]
    assert max(tables[0]["filingDate"]) >= end
    for item in archive["filings"]["files"]:
        if item["filingTo"] < start or item["filingFrom"] > end:
            continue
        page = item["name"]
        assert re.fullmatch(f"CIK{cik}-submissions-[0-9]+.json", page)
        assert sources[page + ".gz"]["url"] == f"https://data.sec.gov/submissions/{page}"
        table = json.loads(gzip.decompress((directory / (page + ".gz")).read_bytes()))
        assert len(table["filingDate"]) == item["filingCount"]
        assert min(table["filingDate"]) == item["filingFrom"]
        tables.append(table)
    assert min(d for table in tables for d in table["filingDate"]) <= start
    return {acc for table in tables for d, form, acc in zip(table["filingDate"], table["form"], table["accessionNumber"], strict=True)
            if start < d <= end and form.removesuffix("/A") in {"25", "25-NSE"}}


def score(forecast_path, directory, ledger, archived):
    scorer = runpy.run_path(str(HERE / "valuation-research-broad-december-2021-score.py"))
    five = scorer["FIVE"]
    config = READ(REGISTER)
    freeze = READ(RESEARCH / "fair-value-september-2005-freeze.json")
    forecast = json.loads(scorer["CHECKED"](forecast_path, freeze["objects"]["forecast.json"]))
    assert forecast["registrationSha256"] == freeze["registrationSha256"] == HASH(REGISTER.read_bytes())
    start, end = forecast["formation"], forecast["terminal"]
    assert (start, end) == (config["formation"], config["terminal"])
    source_path = RESEARCH / "fair-value-september-2005-market.json"
    if archived:
        receipt = READ(RESEARCH / "fair-value-september-2005-score-receipt.json")
        assert receipt["marketRegistrationSha256"] == HASH(source_path.read_bytes())
        assert receipt["forecastSha256"] == freeze["objects"]["forecast.json"]
    else:
        scorer["check_custody"](ledger, start, end)

    market = READ(source_path)
    sources = market["sources"]
    for name, spec in sources.items():
        assert Path(name).name == name
        scorer["CHECKED"](directory / name, spec["sha256"])
    funds = [terminal_positions((directory / name).read_bytes(), spec["tables"], spec["valueScale"], spec["heading"])
             for name, spec in market["funds"].items()]
    assert len(funds) == 2
    engine = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
    index, _, _ = five["chart_splits"](directory / "^GSPC.json")
    assert min(index[start], index[end]) > 0
    ratio = index[end] / index[start]
    rows, actual, cases = [], {}, []
    assert {row["issuerId"] for row in forecast["included"]} == market["symbols"].keys()
    rules = READ(scorer["PRICE_RULES"])
    verify_notice = scorer["INTERIM"]["verify_notice"]
    for row in forecast["included"]:
        issuer, sid = row["issuerId"], row["securityId"]
        ticker = market["symbols"][issuer]
        value, proof = None, {}
        observed_removals = class_removals(directory, sources, issuer, start, end)
        reviewed = market["reviewedForm25"].get(ticker, {})
        assert observed_removals == reviewed.keys(), ticker
        for accession, terms in reviewed.items():
            name = accession + ".txt"
            assert sources[name]["url"] == f"https://www.sec.gov/Archives/edgar/data/{int(issuer)}/{name}"
            verify_notice(directory / name, *terms)
        if reviewed:
            listing = market["continuedListing"][ticker]
            verify_notice(directory / listing["file"], *listing["terms"])
        distribution = market["noncashActions"].get(ticker)
        key = contemporaneous_key(row["name"])
        first, second = (marks.get(key) for marks in funds)
        if distribution:
            verify_notice(directory / distribution["file"], *distribution["terms"])
            status = "verified-noncash-distribution"
        elif first is None or first != second:
            status = "two-terminal-fund-marks-unconfirmed"
        elif ticker + ".json" not in sources:
            status = "original-daily-share-series-unavailable"
        else:
            result, = READ(directory / (ticker + ".json"))["chart"]["result"]
            assert (result["meta"]["symbol"], result["meta"]["currency"]) == (ticker, "USD")
            value, status, proof = five["marked_price"](directory / (ticker + ".json"), start, end, row["price"], float(first),
                                                        {}, rules["maximumFormationPriceDisagreement"])
        rows.append(row | {"ticker": ticker})
        actual[sid] = {"formationClose": row["price"], "marketCap": row["weight"], "observed": {"5": value}}
        cases.append({"ticker": ticker, "securityId": sid, "status": status, "observedPrice": value} | proof)
    comparisons = scorer["BROAD"]["matched_metrics"](rows, actual, 5, ratio, methods=config["comparisonMethods"])
    methods = config["comparisonMethods"]
    refs = READ(ECONOMICS["CALLS"]["REGISTRATION"])
    call_rows = [row | {"forecasts": row["forecasts"]["5"], "indexRatio": ratio,
                        "observed": actual[row["securityId"]]["observed"]["5"]} for row in rows]
    calls = engine["capital_weighted_calls"]([call_rows], methods, 5, refs["benchmarkRates"][0], refs["minimumDiscount"])
    return {"scope": config["scope"], "formation": start, "terminal": end, "forecastSha256": freeze["objects"]["forecast.json"],
            "marketRegistrationSha256": HASH(source_path.read_bytes()), "indexPriceRatio": ratio, "cases": cases,
            "statusCounts": dict(Counter(row["status"] for row in cases)), "comparisons": comparisons, "capitalWeightedCalls": calls}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    modes.add_parser("freeze").add_argument("formation", type=Path)
    outcome = modes.add_parser("score")
    outcome.add_argument("forecast", type=Path)
    outcome.add_argument("market", type=Path)
    guard = outcome.add_mutually_exclusive_group(required=True)
    guard.add_argument("--ledger", type=Path)
    guard.add_argument("--archived", action="store_true")
    args = parser.parse_args()
    result = freeze(args.formation) if args.mode == "freeze" else score(args.forecast, args.market, args.ledger, args.archived)
    report = json.dumps(result, indent=2, sort_keys=True, allow_nan=False) + "\n"
    if args.mode == "score" and args.archived:
        receipt = READ(RESEARCH / "fair-value-september-2005-score-receipt.json")
        assert HASH(report.encode()) == receipt["objects"]["score.json"]
    print(report, end="")
