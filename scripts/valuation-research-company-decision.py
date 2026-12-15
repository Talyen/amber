"""Build a portable company valuation snapshot from checked filing and forecast archives."""

import argparse
from datetime import date, datetime, timedelta
from decimal import Decimal
import json
import math
from pathlib import Path
import runpy

from lxml import html

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTER = RESEARCH / "fair-value-company-decision-registration.json"
CURRENT = runpy.run_path(str(Path(__file__).with_name("valuation-research-current-stock-screen.py")))
UNDERWRITING = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-underwriting.py")))
READ, HASH = CURRENT["READ"], CURRENT["HASH"]
PRIMARY = "growthAtReasonablePrice"
METHODS = ("upsideProtected", PRIMARY, "normalizedOwnerCash", "reinvestmentDcf", "moatDcf", "researchAdjustedDcf", "adaptive")
SUMMARY = "fair-value-current-stock-screen-2026-11-30-scorecard.json"
RANKING = "fair-value-company-ranking-scorecard.json"
STRESS = "fair-value-shortlist-underwriting-scorecard.json"
BALANCES = {
    "Assets": "Total assets", "LiabilitiesCurrent": "Total current liabilities", "Liabilities": "Total liabilities",
    "CashAndCashEquivalentsAtCarryingValue": "Cash and cash equivalents",
    "AvailableForSaleSecuritiesDebtSecuritiesCurrent": "Marketable debt securities",
    "DebtCurrent": "Short-term debt", "LongTermDebtNoncurrent": "Long-term debt",
}


def rows_in(doc):
    for table in doc.xpath("//table[not(.//table)]"):
        rows = []
        for row in table.xpath("./tr|./tbody/tr"):
            cells = [" ".join(cell.text_content().split()) for cell in row.xpath("./td|./th")]
            if any(cells):
                rows.append([cell for cell in cells if cell and cell != "$"])
        yield rows


def money(row):
    return [Decimal(value.replace(",", "").replace("(", "-").replace(")", "")) if value not in {"\u2014", "–", "-"} else Decimal(0)
            for value in row[1:]]


def release_tables(data, filing_metadata):
    doc = html.fromstring(data)
    consolidated = []
    assets = []
    for table in rows_in(doc):
        labels = [r[0] for r in table]
        if ("Three Months Ended" in labels and "Operating income" in labels and
                "Weighted average shares used in per share computation:" in labels):
            consolidated.append(table)
        if {"Total assets", "Total liabilities", "Shareholders' equity"} <= set(labels):
            assets.append(table)
    income, = consolidated
    balance, = assets
    day, prior = (date.fromisoformat(filing_metadata[k]) for k in ("periodEnd", "priorPeriodEnd"))
    dates = next(row for row in income if row[0].startswith(day.strftime("%B %d").replace(" 0", " ")))
    assert [val.strip(",") for val in dates[:2]] == [d.strftime("%B %d").replace(" 0", " ") for d in (day, prior)]
    years = income[income.index(dates) + 1]
    assert years[:2] == [str(day.year), str(prior.year)]
    assert any("Nine Months Ended" in row for row in income[:income.index(dates)])
    for table in (income, balance):
        assert any(r[0].startswith(day.strftime("%B %d").replace(" 0", " ")) for r in table)
    index = next(i for i, r in enumerate(income) if r[0] == "Weighted average shares used in per share computation:")
    named = {"revenue": "Revenue", "operatingIncome": "Operating income", "netIncome": "Net income"}
    values = {field: money(next(row for row in income[:index] if row[0] == label)) for field, label in named.items()}
    assert all(len(vector) == len(dates) == 4 for vector in values.values())
    assert dates[:2] == dates[2:] and years[:2] == years[2:]
    shares = money(next(row for row in income[index:] if row[0] == "Diluted"))[:2]
    eps = money(next(row for row in income[:index] if row[0] == "Diluted"))[:2]
    assert len(shares) == len(eps) == 2
    assert all(abs(net / count - per_share) <= Decimal("0.005") for net, count, per_share in zip(values["netIncome"][:2], shares, eps, strict=True))
    selected = {tag: money(next(row for row in balance if row[0] == caption))[0] for tag, caption in BALANCES.items()}
    equity = money(next(row for row in balance if row[0] == "Shareholders' equity"))[0]
    assert selected["Assets"] == selected["Liabilities"] + equity
    assert "(In millions)" in {r[0] for r in balance}
    unit = 1_000_000
    days = filing_metadata["periodDays"]
    assert 70 <= days <= 110 and 345 <= (day - prior).days <= 385
    periods = {}
    for i, (name, end) in enumerate(zip(("current", "prior"), (day, prior), strict=True)):
        periods[name] = {"start": (end - timedelta(days=days - 1)).isoformat(), "end": end.isoformat(), "days": days,
                         **{k: int(values[k][i] * unit) for k in ("revenue", "operatingIncome")}}
    year_to_date = {name: {k: int(values[k][i + 2] * unit) for k in ("revenue", "operatingIncome")}
                    for i, name in enumerate(("current", "prior"))}
    return periods, year_to_date, [int(n * unit) for n in shares], int(values["netIncome"][0] * unit), {k: int(v * unit) for k, v in selected.items()}


def quarter_and_year_release(data, metadata):
    tables = list(rows_in(html.fromstring(data)))
    day, prior = (date.fromisoformat(metadata[key]) for key in ("periodEnd", "priorPeriodEnd"))
    dates = [label.strftime("%B %d,%Y").replace(" 0", " ") for label in (day, prior)]
    income, = [table for table in tables if table[:2] == [
        ["Three Months Ended", "Twelve Months Ended"], ["(In millions, except per share amounts)", *dates, *dates]]
        and {"Revenue", "Income from operations", "Weighted average number of shares:"} <= {row[0] for row in table}]
    balance, = [table for table in tables if table[0] == ["(In millions)", *dates]
                and {"Total assets", "Total liabilities", "Total stockholders’ equity"} <= {row[0] for row in table}]
    sections = {row[0]: idx for idx, row in enumerate(income) if row[0].endswith(":")}
    counts_at = sections["Weighted average number of shares:"]
    earnings_at = sections["Earnings per share:"]
    row = {item[0]: money(item) for item in income[2:earnings_at] if len(item) > 1}
    shares, eps = (money(next(r for r in part if r[0] == "Diluted"))
                   for part in (income[counts_at + 1:], income[earnings_at + 1:counts_at]))
    revenue, operating, net = (row[k] for k in ("Revenue", "Income from operations", "Net income"))
    assert revenue == [cost + profit for cost, profit in zip(row["Cost of products sold"], row["Gross profit"], strict=True)]
    assert operating == [profit - cost for profit, cost in zip(row["Gross profit"], row["Total operating expenses"], strict=True)]
    for profit, count, per_share in zip(net, shares, eps, strict=True):
        half = Decimal("0.5")
        cents = Decimal("0.005")
        assert (profit - half) / (count + half) <= per_share + cents
        assert (profit + half) / (count - half) >= per_share - cents
    selected = {tag: money(next(r for r in balance if r[0] == caption))[0]
                for tag, caption in BALANCES.items() if tag != "AvailableForSaleSecuritiesDebtSecuritiesCurrent"}
    equity = money(next(r for r in balance if r[0] == "Total stockholders’ equity"))[0]
    assert selected["Assets"] == selected["Liabilities"] + equity
    days = metadata["periodDays"]
    assert 70 <= days <= 110 and 345 <= (day - prior).days <= 385
    periods = {}
    full_year = {}
    for i, (name, end) in enumerate(zip(("current", "prior"), (day, prior), strict=True)):
        periods[name] = {"start": (end - timedelta(days=days - 1)).isoformat(), "end": end.isoformat(), "days": days,
                         "revenue": int(revenue[i] * 1_000_000), "operatingIncome": int(operating[i] * 1_000_000)}
        full_year[name] = {"revenue": int(revenue[i + 2] * 1_000_000), "operatingIncome": int(operating[i + 2] * 1_000_000)}
    return periods, full_year, [int(n * 1_000_000) for n in shares[:2]], int(net[0] * 1_000_000), {
        key: int(value * 1_000_000) for key, value in selected.items()}


def build_release(meta, evidence, inputs, exhibits, *, screen_rules=None):
    if screen_rules is None:
        screen_rules = READ(CURRENT["REGISTER"])
    path = exhibits / meta["file"]
    raw = path.read_bytes()
    assert HASH(raw) == meta["sha256"]
    ticker, cik, accession = (meta[k] for k in ("ticker", "issuerId", "accession"))
    key = f"catalogs/{cik}.json.gz"
    hashes = {}
    catalog = CURRENT["read_source"](inputs / "catalogs", cik, hashes)
    assert hashes[key] == evidence["sources"][key]
    assert int(catalog["cik"]) == int(cik)
    dates = catalog["filings"]["recent"]
    i = dates["accessionNumber"].index(accession)
    assert dates["form"][i] == "8-K" and dates["filingDate"][i] == meta["filed"]
    cutoff = datetime.fromisoformat(screen_rules["cutoffUtc"].replace("Z", "+00:00"))
    accepted = datetime.fromisoformat(dates["acceptanceDateTime"][i].replace("Z", "+00:00"))
    assert accepted < cutoff and accepted.date().isoformat() == meta["filed"]
    previous, = [row for row in evidence["withheld"] if row["issuerId"] == cik and row["ticker"] == ticker]
    assert previous["reason"] == "periodic-filing-not-current"
    assert previous["filing"]["periodEnd"] < meta["periodEnd"] < evidence["formation"]
    assert (date.fromisoformat(evidence["formation"]) - date.fromisoformat(meta["periodEnd"])).days <= screen_rules["maxFilingAgeDays"]
    parser = {None: release_tables, "quarter-and-fiscal-year": quarter_and_year_release}[meta.get("statementLayout")]
    spans, year_to_date, (now, prior), income, balances = parser(raw, meta)
    filing = {"accession": accession, "acceptedAt": accepted.isoformat(), "filed": meta["filed"], "form": "8-K",
              "document": Path(meta["url"]).name, "periodEnd": meta["periodEnd"], "sourceUrl": meta["url"]}
    return {"filing": filing, "periods": {"revenueTag": "Consolidated revenue from earnings release", **spans}, "yearToDate": year_to_date,
            "shares": {"accession": accession, "current": now, "prior": prior, "logShareGrowth": math.log(now / prior)},
            "netIncome": income, "exposure": {},
            "balanceFacts": {tag: {"accn": accession, "end": meta["periodEnd"], "filed": meta["filed"], "val": value, "form": "8-K"}
                             for tag, value in balances.items()}, "priorExclusion": previous}


def targets(row, ref, current_multiple):
    qualify = row["screenHealth"]["pass"] and row["signals"] is not None and row["signals"]["revenueGrowth"] > 0
    scenarios = None
    if qualify and row["currentMultiple"] is not None and UNDERWRITING["annual_rates"](row["annualRecords"], 3):
        _, scenarios, _ = UNDERWRITING["operating_scenarios"](row, current_multiple,
                                                            {"horizons": [3, 5, 7], "threshold": ref["minimumDiscount"], "compression": 0.8})
    results = {}
    for h, values in row["forecasts"].items():
        horizon = int(h)
        modeled = {}
        for name in METHODS:
            value = values[name]
            modeled[name] = {"horizonPrice": value, "maxQuoteAtDiscount": {}}
            if value is not None:
                for rate in ref["benchmarkRates"]:
                    modeled[name]["maxQuoteAtDiscount"][str(rate)] = value / (1 + rate) ** horizon * (1 - ref["minimumDiscount"])
        comparisons = {}
        if scenarios:
            for name in ("noMultipleExpansion", "compressedExitMultiple", "fiveYearGrowthCompressedExit"):
                scenario = scenarios[h]["exitCases"].get(name)
                comparisons[name] = {key: scenario[key] for key in ("operatingEarningsMultiple", "quoteThresholdFor20PctDiscount",
                                                                    "requiredAnnualRevenueGrowthAtNormalizedMargin",
                                                                    "requiredTerminalRevenueAtNormalizedMargin",
                                                                    "sensitivityValueFromReportedSalesGrowth",
                                                                    "clearsDiscountAtReportedSalesGrowth")} if scenario else None
        results[h] = {"fixedQuotePaths": {str(rate): row["price"] * (1 + rate) ** horizon for rate in ref["benchmarkRates"]},
                      "forecasts": modeled, "underwriting": comparisons}
    growth = row["observedOperatingLogGrowth"]
    return {"ticker": row["ticker"], "issuerId": row["issuerId"], "securityId": row["securityId"], "name": row["name"],
            "formationPrice": row["price"], "quoteEvidence": row["priceEvidence"], "filing": row["filing"],
            "healthyGrowth": qualify, "health": row["screenHealth"], "marketCapitalizationProxy": row["weight"],
            "growthEvidence": row["signals"], "recentOperatingEarningsGrowth": math.expm1(growth) if growth is not None else None,
            "adaptiveApproach": row["adaptiveRoute"], "annualizedRevenueBase": row["facts"]["current"]["revenue"] * 365.2425 / row["facts"]["current"]["days"],
            "horizons": results}


def build(screen_file, inputs, exhibits):
    rules = READ(REGISTER)
    for file, pin in rules["inputs"].items():
        assert HASH((RESEARCH / file).read_bytes()) == pin, file
    metadata = READ(RESEARCH / SUMMARY)
    assert HASH(screen_file.read_bytes()) == metadata["archivedObjects"]["final-screen.json"]
    base = READ(screen_file)
    ranking = READ(RESEARCH / RANKING)["current"]["fiveYearRanking"]["upsideProtected"]
    stress = READ(RESEARCH / STRESS)
    assert stress["sourceForecastSha256"] == metadata["archivedObjects"]["final-screen.json"]
    ref = READ(RESEARCH / "fair-value-undervaluation-registration.json")
    companies = [targets(r, ref, base["book"]["medianMultiple"]) for r in base["book"]["rows"]]
    index = {r["ticker"]: r for r in companies}
    watchlist = [r["ticker"] for r in metadata["screen"]["shortlist"]]
    assert len(watchlist) == stress["coverage"]
    for h, buckets in stress["clearsHurdleAtReportedSalesGrowth"].items():
        for method, names in buckets.items():
            verified = [ticker for ticker in watchlist if (case := index[ticker]["horizons"][h]["underwriting"].get(method))
                        and case["clearsDiscountAtReportedSalesGrowth"]]
            assert set(verified) == set(names)
    reports = {r["issuerId"]: build_release(r, base, inputs, exhibits) for r in rules["reports"]}
    expanded = CURRENT["run"](inputs, inputs / "pins/class-ledger.json", inputs / "pins/spy-sponsor-daily.xlsx", earnings_releases=reports)
    assert expanded["sources"] == base["sources"]
    additional = [targets(row, ref, expanded["book"]["medianMultiple"]) | {"sourceTier": "provisional-earnings-release"}
                  for row in expanded["book"]["rows"] if row["issuerId"] in reports and row["filing"]["form"] == "8-K"]
    assert {r["issuerId"] for r in additional} == set(reports)
    assert len(expanded["book"]["rows"]) == len(companies) + len(additional)
    for company in additional:
        company["previousScreenExclusion"] = reports[company["issuerId"]]["priorExclusion"]["reason"]
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()), "formation": base["formation"],
            "sources": {"mainScreenSha256": HASH(screen_file.read_bytes()), "scorecards": rules["inputs"], "additionalReports": rules["reports"]},
            "publishedPeriodicCoverage": len(companies), "provisionalCoverage": len(additional), "coveredUniverse": base["issuerUniverse"],
            "discount": ref["minimumDiscount"], "benchmarkRates": ref["benchmarkRates"],
            "watchlist": watchlist, "priorityReview": ranking["watchlistOverlap"], "underwritingClearsHurdle": stress["clearsHurdleAtReportedSalesGrowth"],
            "companies": companies + additional, "withheld": base["withheld"]}


def snapshot_json(book):
    # Keep each company on a single record. The offline reader formats the
    # selected records as tables, and the snapshot stays easy to diff.
    fields = []
    for name, value in book.items():
        if name in {"companies", "withheld"}:
            items = ",\n".join("    " + json.dumps(row, separators=(",", ":")) for row in value)
            encoded = "[\n" + items + "\n  ]"
        else:
            encoded = json.dumps(value, separators=(",", ":"))
        fields.append("  " + json.dumps(name) + ": " + encoded)
    return "{\n" + ",\n".join(fields) + "\n}"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("screen", type=Path)
    parser.add_argument("inputs", type=Path)
    parser.add_argument("exhibits", type=Path)
    args = parser.parse_args()
    print(snapshot_json(build(args.screen, args.inputs, args.exhibits)))
