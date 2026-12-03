"""Replay the later-period development price comparison from the retained sources."""

import hashlib
import json
import sys
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

RESEARCH = Path(__file__).resolve().parent.parent / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-calibrated-september-registration.json"
SOURCES = {
    "ivv.xml": ("0001100663", "S000004310", "https://www.sec.gov/Archives/edgar/data/1100663/000207169126029094/primary_doc.xml"),
    "spym.xml": ("0001064642", "S000006983", "https://www.sec.gov/Archives/edgar/data/1064642/000141036826123692/primary_doc.xml"),
}
SPINOFF = "https://www.sec.gov/Archives/edgar/data/64040/000110465926080005/tm2619099d1_8k.htm"
CHART = "https://query1.finance.yahoo.com/v8/finance/chart/{ticker}?period1=1695859200&period2=1790985600&interval=1d&events=div%2Csplits"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fund_marks(path, filer, series, session):
    root = ET.parse(path)
    info = root.find(".//{*}genInfo")
    assert info is not None and info.findtext("{*}regCik") == filer
    assert info.findtext("{*}seriesId") == series and info.findtext("{*}repPdDate") == session
    positions = {}
    for row in root.findall(".//{*}invstOrSec"):
        isin = row.find("./{*}identifiers/{*}isin")
        if isin is None or row.findtext("{*}units") != "NS" or row.findtext("{*}curCd") != "USD":
            continue
        value = float(row.findtext("{*}valUSD"))
        shares = float(row.findtext("{*}balance"))
        if value > 0 and shares > 0:
            key = isin.attrib["value"]
            positions.setdefault(key, []).append(value / shares)
    return {key: sum(values) / len(values) for key, values in positions.items() if max(values) - min(values) <= 0.01}


def chart_data(path):
    result, = json.loads(path.read_text())["chart"]["result"]
    assert result["meta"]["symbol"] == path.stem and result["meta"]["currency"] == "USD"
    local = ZoneInfo("America/New_York")
    def session(value):
        return datetime.fromtimestamp(value, local).date().isoformat()

    prices = result["indicators"]["quote"][0]["close"]
    assert len(result["timestamp"]) == len(prices)
    closes = dict(zip(map(session, result["timestamp"]), prices))
    events = result.get("events", {})
    changes = [session(row["date"]) for kind, rows in events.items() if kind != "dividends" for row in rows.values()]
    return closes, changes


def summarize(rows):
    assert rows
    total_cap = sum(row[0] for row in rows)
    values = {method: sum(abs(predictions[method] - actual) * cap * 100 for cap, actual, predictions in rows) / total_cap
              for method in rows[0][2]}
    return {"issuers": len(rows), "marketCap": total_cap, "maePp": values}


def main(formation_path, candidate_path, directory):
    registration = json.loads(REGISTRATION.read_text())
    assert sha(RESEARCH / "history.json") == registration["custodyHistorySha256"]
    assert sha(formation_path) == registration["formationForecastSha256"]
    assert sha(candidate_path) == registration["frozenCandidateSha256"]
    formation = json.loads(formation_path.read_text())
    candidate = json.loads(candidate_path.read_text())
    assert candidate["model"] == registration["model"]
    forecasts = {row["issuerId"]: row for row in candidate["forecasts"]}
    assert len(forecasts) == registration["issuers"]
    registered = {path: {"url": url, "sha256": sha(directory / path)} for path, (_, _, url) in SOURCES.items()}
    from_date, through = registration["formation"][:10], registration["terminalSession"]
    funds = [fund_marks(directory / path, filer, series, through) for path, (filer, series, _) in SOURCES.items()]
    spinoff = directory / "spgi-8k.htm"
    assert "MBGL" in spinoff.read_text() and "July 1, 2026" in spinoff.read_text()
    registered[spinoff.name] = {"url": SPINOFF, "sha256": sha(spinoff)}
    rows, withholding = [], {}
    for index, row in enumerate(formation["roster"]):
        forecast = forecasts.get(row["issuerId"])
        if forecast is None:
            continue
        assert (row["marketCap"], row["formationClose"]) == (forecast["marketCap"], forecast["formationClose"])
        ticker = row["ticker"]
        chart = directory / f"{ticker}.json"
        registered[chart.name] = {"url": CHART.format(ticker=ticker), "sha256": sha(chart)}
        if ticker == "SPGI":
            withholding[ticker] = "Noncash distribution of Mobility Global during the comparison."
            continue
        closes, changes = chart_data(chart)
        isin = row["securityId"].removeprefix("ISIN:")
        terminal, corroboration = (fund.get(isin) for fund in funds)
        start, end = closes.get(from_date), closes.get(through)
        p = row["formationClose"]
        if any(from_date < day <= through for day in changes):
            withholding[ticker] = "Share-basis change in the market record."
        elif None in (terminal, corroboration, start, end) or max(abs(terminal - corroboration), abs(terminal - end), abs(p - start)) > 0.01:
            withholding[ticker] = "Missing or conflicting endpoint share-class prices."
        else:
            rows.append((row["marketCap"], terminal / p, {
                "intrinsic": formation["variants"][0]["estimates"][index][0] / p,
                "marketAnchored": formation["marketAnchoredEstimates"][index][0] / p,
                "fixed8": 1.08 ** 3, "fixed10": 1.10 ** 3, "calibrated": forecast["fairValue"]["3"] / p,
            }))
    largest = max(row[0] for row in rows)
    print(json.dumps({
        "role": "later-period-development-price-comparison", "registrationSha256": sha(REGISTRATION),
        "formation": from_date, "terminal": through,
        "primary": summarize(rows), "withoutLargest": summarize([row for row in rows if row[0] < largest]),
        "withheld": withholding, "sources": registered, "archive": json.loads((directory / "hosted.json").read_text()),
        "limitation": "Later historical period with overlapping calendar exposure. Same-class fund marks and a daily market-series event check. The market-series check is not an exhaustive corporate-action archive. Five- and seven-year outcomes for this cohort have yet to mature."
    }, indent=2))


if __name__ == "__main__":
    main(*(Path(arg) for arg in sys.argv[1:]))
