"""Evaluate a registered frozen formation at independently verified endpoints."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import runpy
from urllib.parse import urlsplit
from xml.etree import ElementTree
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
FORMATION = runpy.run_path(str(ROOT / "scripts/valuation-research-december-2020-formation.py"))
INTERIM = runpy.run_path(str(ROOT / "scripts/valuation-research-march-2020-interim-score.py"))
EXTRA = runpy.run_path(str(ROOT / "scripts/valuation-research-additional-five-year.py"))
OPERATING = FORMATION["OPERATING"]
READ, HASH = FORMATION["READ"], FORMATION["HASH"]
SPLITS = {**INTERIM["SPLITS"], **{k: EXTRA["SPLITS"][k] for k in ("TSLA", "NFLX", "AVGO")}}
DISTRIBUTIONS = {
    **{k: INTERIM["DISTRIBUTIONS"][k] for k in ("MRK", "T")},
    **EXTRA["DISTRIBUTIONS"],
    "CMCSA": ("CMCSA-2026.htm", "Versant", "January 2, 2026"),
}
PRIOR = RESEARCH / "fair-value-operating-per-share-score.json"
FREEZE = RESEARCH / "fair-value-december-2020-forward-review-freeze.json"
EXPECTED_FREEZE = RESEARCH / "fair-value-expected-price-freeze.json"
EASTERN = ZoneInfo("America/New_York")


def expected_test_score(challenger_file, formation, forecast_hash, eligible, marks, selected):
    receipt = READ(EXPECTED_FREEZE)
    assert HASH(challenger_file.read_bytes()) == receipt["objects"]["next-test.json"]
    registered = READ(challenger_file)
    assert registered["formation"] == formation and registered["existingForecastSha256"] == forecast_hash
    assert receipt["registrationSha256"] == registered["registrationSha256"]
    h = registered["horizon"]
    close = datetime.fromisoformat(registered["scheduledCloseUtc"].replace("Z", "+00:00"))
    frozen = datetime.fromisoformat(receipt["frozenAtUtc"].replace("Z", "+00:00"))
    assert h in selected and selected[h]["close"] == close.astimezone(EASTERN).date().isoformat() and frozen < close
    original = {row["ticker"]: row for row in eligible}
    assert len(original) == len(registered["rows"]) and set(original) == {r["ticker"] for r in registered["rows"]}
    matched, total = [], 0.0
    for pin in registered["rows"]:
        ticker = pin["ticker"]
        existing = original[ticker]
        assert all(pin[key] == existing[key] for key in ("securityId", "issuerId", "price", "weight"))
        for method in ("fixed8", "fixed10", "pricedGrowth", "upsideProtected"):
            assert pin["forecasts"][method] == existing["forecasts"][str(h)][method]
        total += pin["weight"]
        actual = marks[(formation, h, ticker)]
        if actual is not None:
            errors = {method: 100 * (price - actual) / pin["price"] for method, price in pin["forecasts"].items()}
            matched.append({"ticker": ticker, "weight": pin["weight"], "errors": errors})
    weight = sum(r["weight"] for r in matched)
    biggest = max(matched, key=lambda r: r["weight"])["ticker"]
    summarize = OPERATING["PRIOR"]["statistics_for"]
    return {"horizon": h, "candidate": registered["candidate"], "forecastSha256": receipt["objects"]["next-test.json"],
            "eligible": len(original), "matched": len(matched), "eligibleWeightShare": weight / total,
            "metrics": summarize(matched, registered["comparisons"]), "largestMatchedIssuer": biggest,
            "withoutLargest": summarize([r for r in matched if r["ticker"] != biggest], registered["comparisons"])}


def score(forecast_file, outcomes_dir, archive, *, reg_file=FORMATION["REGISTRY"], freeze_file=FREEZE,
          horizons=None, expected_test=None, fundamentals_test=None, business_economics_test=None, underwriting_test=None,
          trailing_earnings_test=None, company_ranking_test=None, economic_peers_test=None, market_cape_test=None):
    registration = READ(reg_file)
    archive_index = READ(freeze_file)
    assert HASH(forecast_file.read_bytes()) == archive_index["objects"]["forecast.json"]
    assert archive_index["registrationSha256"] == HASH(reg_file.read_bytes())
    forecast = READ(forecast_file)
    formation = forecast["formation"]
    assert forecast["registrationSha256"] == archive_index["registrationSha256"]
    assert formation == registration["formation"]
    assert HASH(PRIOR.read_bytes()) == registration["controls"]["newForecastScoreSha256"]
    selected = {int(scope): endpoint for scope, endpoint in registration["outcomes"].items()
                if horizons is None or int(scope) in horizons}
    if not selected or (horizons is not None and set(selected) != set(horizons)):
        raise ValueError("Supply at least one registered outcome horizon.")
    for years, endpoint in selected.items():
        close = endpoint["close"]
        session_close = datetime.fromisoformat(close + "T16:00:00").replace(tzinfo=EASTERN)
        if datetime.now(EASTERN) <= session_close:
            raise ValueError(f"The {years}-year close on {close} has yet to mature.")
        if endpoint.get("requireUnobservedAtFreeze"):
            frozen_at = datetime.fromisoformat(archive_index["frozenAtUtc"].replace("Z", "+00:00"))
            if frozen_at.tzinfo is None or frozen_at >= session_close:
                raise ValueError(f"The archived forecasts must precede the {years}-year close.")
    urls = READ(outcomes_dir / "source-urls.json")
    sources = {name: {"url": url, "sha256": HASH((outcomes_dir / name).read_bytes())} for name, url in urls.items()}
    marks, detail = {}, {}
    for years, endpoint in selected.items():
        close = endpoint["close"]
        report_date = endpoint["reportDate"]
        funds = []
        for name, listed in endpoint["funds"].items():
            url = urls[name]
            if "url" in listed:
                assert url == listed["url"]
            else:
                address = urlsplit(url)
                assert address.scheme == "https" and address.netloc == "www.sec.gov"
                assert address.path.startswith(f"/Archives/edgar/data/{int(listed['cik'])}/")
                assert address.path.endswith("/primary_doc.xml")
            file = outcomes_dir / name
            if "series" in listed:
                assert ElementTree.parse(file).findtext(".//{*}seriesId") == listed["series"]
            funds.append(INTERIM["FUND_MARKS"](file, report_date, listed["cik"]))
        assert len(funds) == 2
        distributions = {ticker: notice for ticker, notice in DISTRIBUTIONS.items()
                         if formation < datetime.strptime(notice[2], "%B %d, %Y").date().isoformat() <= close}
        records = []
        for row in forecast["eligible"]:
            price, factor, reason = INTERIM["original_share_price"](row, outcomes_dir, formation, close, funds,
                                                                     splits=SPLITS, distributions=distributions)
            ticker = row["ticker"]
            marks[(formation, years, ticker)] = price
            records.append({"ticker": ticker, "securityId": row["securityId"], "weight": row["weight"],
                            "actual": price, "splitFactor": factor, "reason": reason})
        detail[years] = {"terminal": close, "fundReportingDate": report_date, "outcomes": records}
    windows = OPERATING["evaluate"]({formation: forecast["eligible"]}, marks, tuple(sorted(detail)), include_cases=True)
    for row in windows:
        row.update(detail[row["horizon"]])
    previous = READ(PRIOR)["report"]
    if "previousReview" in registration:
        manifest = registration["previousReview"]
        path = RESEARCH / manifest["path"]
        assert HASH(path.read_bytes()) == manifest["sha256"]
        previous = previous + READ(path)["windows"]
    rollup = OPERATING["PRIOR"]["across_dates"]
    book = windows + previous
    assert len({row["formation"] for row in book}) == 1 + len({row["formation"] for row in previous})
    previous_dates = OPERATING["PRIOR"]["across_dates"](previous)
    result = {"role": forecast["role"], "formation": formation, "forecastSha256": archive_index["objects"]["forecast.json"],
            "outcomeArchiveSha256": archive, "registrationSha256": archive_index["registrationSha256"],
            "sizing": "Use original SPY holding values grouped by issuer.",
            "eligible": len(forecast["eligible"]), "excluded": [
                {key: row[key] for key in ("ticker", "securityId", "reason", "weight")} for row in forecast["excluded"]],
            "windows": windows, "totalFormations": len({row["formation"] for row in book}),
            "totalPriceWindows": len(book), "previousAverage": previous_dates, "combinedAverage": rollup(book),
            "combinedWithoutLargest": rollup(book, "withoutLargest"),
            "combinedByHorizon": {str(h): rollup([row for row in book if row["horizon"] == h]) for h in (3, 5, 7)},
            "limitation": registration["classification"], "sources": sources}
    if expected_test is not None:
        result["expectedPriceComparison"] = expected_test_score(expected_test, formation, result["forecastSha256"],
                                                                 forecast["eligible"], marks, selected)
    if formation == "2021-12-31" and 5 in selected:
        stock_calls = runpy.run_path(str(Path(__file__).with_name("valuation-research-undervaluation.py")))
        company_marks = {row["ticker"]: marks[(formation, 5, row["ticker"])] for row in forecast["eligible"]}
        extra = ({row["ticker"]: row["forecasts"] for row in READ(expected_test)["rows"]}
                 if expected_test is not None else None)
        result["stockCalls"] = stock_calls["new_endpoint"](formation, result["forecastSha256"], forecast["eligible"],
                                                          5, selected[5]["close"], company_marks, extra)
        if fundamentals_test is not None:
            fundamentals = runpy.run_path(str(Path(__file__).with_name("valuation-research-normalized-fundamentals.py")))
            result["normalizedFundamentalsComparison"] = fundamentals["forward"](
                fundamentals_test, formation, 5, selected[5]["close"], result["forecastSha256"], forecast["eligible"], company_marks)
        if business_economics_test is not None:
            economics = runpy.run_path(str(Path(__file__).with_name("valuation-research-business-economics.py")))
            result["businessEconomicsComparison"] = economics["forward"](
                business_economics_test, formation, 5, selected[5]["close"], result["forecastSha256"], forecast["eligible"], company_marks)
        if underwriting_test is not None:
            underwriting = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-underwriting-validation.py")))
            result["shortlistUnderwritingComparison"] = underwriting["forward"](
                underwriting_test, formation, 5, selected[5]["close"], result["forecastSha256"], forecast["eligible"],
                company_marks, outcomes_dir / "sp500.csv", sources["sp500.csv"])
        if trailing_earnings_test is not None:
            trailing = runpy.run_path(str(Path(__file__).with_name("valuation-research-trailing-earnings.py")))
            result["trailingEarningsComparison"] = trailing["forward"](
                trailing_earnings_test, formation, 5, selected[5]["close"], result["forecastSha256"], forecast["eligible"],
                company_marks, outcomes_dir / "sp500.csv", sources["sp500.csv"])
        if company_ranking_test is not None:
            ranking = runpy.run_path(str(Path(__file__).with_name("valuation-research-company-ranking.py")))
            result["companyRankingComparison"] = ranking["forward"](
                company_ranking_test, formation, 5, selected[5]["close"], result["forecastSha256"], forecast["eligible"],
                company_marks, outcomes_dir / "sp500.csv", sources["sp500.csv"])
        if economic_peers_test is not None:
            peers = runpy.run_path(str(Path(__file__).with_name("valuation-research-economic-peers.py")))
            result["economicPeersComparison"] = peers["forward"](
                economic_peers_test, formation, 5, selected[5]["close"], result["forecastSha256"], forecast["eligible"],
                company_marks, outcomes_dir / "sp500.csv", sources["sp500.csv"])
        if market_cape_test is not None:
            market_cape = runpy.run_path(str(Path(__file__).with_name("valuation-research-market-cape.py")))
            result["marketCapeComparison"] = market_cape["forward"](
                market_cape_test, formation, 5, selected[5]["close"], result["forecastSha256"], forecast["eligible"],
                company_marks, outcomes_dir / "sp500.csv", sources["sp500.csv"])
    elif any(path is not None for path in (fundamentals_test, business_economics_test, underwriting_test, trailing_earnings_test,
                                          company_ranking_test, economic_peers_test, market_cape_test)):
        raise ValueError("The registered stock comparisons require the December 2021 five-year endpoint.")
    return result


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("forecast", type=Path)
    cli.add_argument("outcomes", type=Path)
    cli.add_argument("archive_sha")
    cli.add_argument("--registration", type=Path, default=FORMATION["REGISTRY"])
    cli.add_argument("--freeze", type=Path, default=FREEZE)
    cli.add_argument("--horizon", action="append", type=int)
    cli.add_argument("--expected-test", type=Path)
    cli.add_argument("--fundamentals-test", type=Path)
    cli.add_argument("--business-economics-test", type=Path)
    cli.add_argument("--underwriting-test", type=Path)
    cli.add_argument("--trailing-earnings-test", type=Path)
    cli.add_argument("--company-ranking-test", type=Path)
    cli.add_argument("--economic-peers-test", type=Path)
    cli.add_argument("--market-cape-test", type=Path)
    args = cli.parse_args()
    print(json.dumps(score(args.forecast, args.outcomes, args.archive_sha, reg_file=args.registration,
                           freeze_file=args.freeze, horizons=args.horizon, expected_test=args.expected_test,
                           fundamentals_test=args.fundamentals_test, business_economics_test=args.business_economics_test,
                           underwriting_test=args.underwriting_test, trailing_earnings_test=args.trailing_earnings_test,
                           company_ranking_test=args.company_ranking_test, economic_peers_test=args.economic_peers_test,
                           market_cape_test=args.market_cape_test), indent=2))
