"""Extend the frozen June 2021 rehearsal with original-share evidence for its $100B roster."""

import argparse
from collections import Counter
from datetime import date, timedelta
import gzip
import json
from pathlib import Path
import re
import runpy


SCORE = runpy.run_path(str(Path(__file__).with_name("valuation-research-broad-december-2021-score.py")))
RESEARCH, READ, HASH = (SCORE[k] for k in ("RESEARCH", "READ", "HASH"))
BASE = "fair-value-broad-june-2021"
AUDIT = RESEARCH / (BASE + "-price-audit-sources.json")


def filings_for_class(name, issuer, through, start, open_source):
    catalog_url = f"https://data.sec.gov/submissions/CIK{issuer}.json"
    root = json.loads(gzip.decompress(open_source(name + ".json.gz", catalog_url)))
    assert root["cik"] == issuer
    recent = root["filings"]["recent"]
    assert max(recent["filingDate"]) >= through
    tables = [recent]
    older = root["filings"]["files"]
    for entry in older:
        if entry["filingTo"] <= start:
            continue
        file = entry["name"]
        assert re.fullmatch(f"CIK{issuer}-submissions-[0-9]+.json", file)
        page = json.loads(open_source(file, f"https://data.sec.gov/submissions/{file}"))
        assert min(page["filingDate"]) <= entry["filingFrom"] <= entry["filingTo"] <= max(page["filingDate"]), file
        assert len(page["filingDate"]) == entry["filingCount"]
        tables.append(page)
    assert min(day for table in tables for day in table["filingDate"]) <= start
    return {
        accession: form
        for table in tables
        for day, form, accession in zip(table["filingDate"], table["form"], table["accessionNumber"], strict=True)
        if start < day <= through and form.removesuffix("/A") in {"25", "25-NSE"}
    }


def price_audit(forecast_path, market, baseline_path, evidence):
    freeze = READ(RESEARCH / (BASE + "-freeze.json"))
    rehearsal = READ(RESEARCH / (BASE + "-five-year-rehearsal.json"))
    registration = READ(RESEARCH / (BASE + "-registration.json"))
    outcome = READ(RESEARCH / (BASE + "-five-year-rehearsal-registration.json"))["outcome"]
    book = json.loads(SCORE["CHECKED"](forecast_path, freeze["objects"]["forecast.json"]))
    baseline_hash = rehearsal["objects"]["score.json"]
    baseline = json.loads(SCORE["CHECKED"](baseline_path, baseline_hash))
    assert baseline["forecastSha256"] == freeze["objects"]["forecast.json"]
    start, end, horizon = baseline["formation"], baseline["terminal"], baseline["horizon"]
    assert (start, end, horizon) == (registration["formation"], outcome["close"], 5)
    manifest = json.loads(SCORE["CHECKED"](market / "source-manifest.json", baseline["marketInputManifestSha256"]))
    sources, _ = SCORE["attach_fund_sources"](market, manifest["sources"], start, freeze["registrationSha256"], outcome)
    funds = SCORE["price_sources"](market, sources, outcome["reportDate"], outcome["funds"])
    SCORE["CHECKED"](market / "sp500.csv", sources["sp500.csv"]["sha256"])
    index = SCORE["BROAD"]["V"]["market_closes"](market / "sp500.csv")
    cases = {row["securityId"]: row for row in baseline["cases"]}
    rows = [row | {"ticker": cases[row["securityId"]]["ticker"] or row["securityId"]}
            for row in SCORE["eligible_rows"](book, registration) if row["eligible"]]
    cohort = {row["ticker"]: row for row in rows if row["weight"] >= registration["comparisons"]["marketCapCuts"][-1]}
    remaining = {row["ticker"] for row in cohort.values() if cases[row["securityId"]]["observedPrice"] is None}
    config = READ(AUDIT)
    assert remaining == config["companies"].keys()
    price_rules = READ(SCORE["PRICE_RULES"])
    late = (date.fromisoformat(end) + timedelta(days=price_rules["postEndpointNasdaqHeadlineLookaheadDays"])).isoformat()
    accessed = {}

    def open_source(name, expected_url=None):
        pin = config["sources"][name]
        if expected_url:
            assert pin["url"] == expected_url
        raw = SCORE["CHECKED"](evidence / name, pin["sha256"])
        accessed[name] = pin
        return raw

    def notice(name, terms):
        open_source(name)
        SCORE["INTERIM"]["verify_notice"](evidence / name, *terms)

    headlines = {
        key: title
        for year in range(int(start[:4]), int(late[:4]) + 1)
        for key, (published, title) in SCORE["NASDAQ"]["alert_index"](open_source(
            f"nasdaq-{year}.html", f"{SCORE['NASDAQ']['ARCHIVE_URL']}&publish_year={year}"), year).items()
        if start < published <= late
    }
    joined = []
    for ticker, review in config["companies"].items():
        row = cohort[ticker]
        sid, issuer = row["securityId"], row["issuerId"]
        assert sid == review["securityId"] and issuer == review["issuerId"]
        filings = filings_for_class(ticker, issuer, late, start, open_source)
        assert filings.keys() == review["form25"].keys(), (ticker, filings)
        for accession, disposition in review["form25"].items():
            file = accession + ".txt"
            open_source(file, f"https://www.sec.gov/Archives/edgar/data/{int(issuer)}/{file}")
            if disposition == "debt":
                titles = re.findall(rb"<descriptionClassSecurity>([^<]+)", (evidence / file).read_bytes())
                assert len(titles) == 1 and re.fullmatch(
                    rb"[0-9.]+% (?:Senior )?Notes due [0-9]{4}", titles[0], flags=re.I), file
            else:
                assert disposition == "exchange-transfer"
                notice(file, ["Common Stock, par value $0.10 per share", "New York Stock Exchange"])
                notice(review["transferSource"], review["transferTerms"])
        symbols = {ticker, *review.get("priorSymbols", [])}
        leads = {key for key, title in headlines.items()
                 if symbols.intersection(SCORE["NASDAQ"]["headline_symbols"](title))
                 or re.search(review["companyTitle"], title, flags=re.I)}
        assert leads == review["nasdaq"].keys(), (ticker, leads)
        for alert, terms in review["nasdaq"].items():
            open_source(alert + ".html", SCORE["NASDAQ"]["ALERT_URL"] + alert)
            SCORE["INTERIM"]["verify_notice"](evidence / (alert + ".html"), sid[7:16], *terms)
        for item in review["issuerNotices"]:
            notice(item["file"], item["terms"])
        splits = {}
        for item in review["splits"]:
            notice(item["file"], item["terms"])
            session, ratio = item["session"], item["newPerOld"]
            assert start < session <= end and ratio > 0 and session not in splits
            splits[session] = ratio
        first, second = (table.get(sid) for table in funds)
        assert first and first == second
        assert SCORE["check_chart"](market, sources, ticker) is None
        actual, status, proof = SCORE["FIVE"]["marked_price"](
            market / (ticker + ".json"), start, end, row["price"], float(first), splits,
            price_rules["maximumFormationPriceDisagreement"])
        assert status == "priced", (ticker, status, proof)
        case = cases[sid]
        joined.append({"ticker": ticker, "securityId": sid, "originalStatus": case["status"],
                       "formationPrice": row["price"], "terminalPrice": actual} | proof)
        cases[sid] = case | {"status": status, "observedPrice": actual} | proof
    assert accessed == config["sources"]
    prices = {row["securityId"]: {"formationClose": row["price"], "marketCap": row["weight"],
                                 "observed": {"5": cases[row["securityId"]]["observedPrice"]}} for row in rows}
    comparison = SCORE["common_comparison"](
        {"originalForecast": baseline["forecastSha256"]}, rows, tuple(registration["comparisons"]["methods"]),
        prices, index[end] / index[start], registration | {"scoreHorizon": horizon})
    return {"scope": "retrospective evidence extension", "formation": start, "terminal": end, "horizon": horizon,
            "originalForecastSha256": baseline["forecastSha256"], "originalScoreSha256": baseline_hash,
            "sourceReceiptSha256": HASH(AUDIT.read_bytes()), "resolvedPrices": joined,
            "statusCounts": dict(Counter(row["status"] for row in cases.values())), "commonFrozenComparison": comparison,
            "cases": list(cases.values())}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("forecast", "market", "baseline", "evidence"):
        parser.add_argument(argument, type=Path)
    args = parser.parse_args()
    print(json.dumps(price_audit(args.forecast, args.market, args.baseline, args.evidence),
                     indent=2, sort_keys=True, allow_nan=False))
