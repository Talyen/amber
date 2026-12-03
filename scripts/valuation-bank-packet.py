"""Build bank inputs from a verified public valuation packet without a database."""
import argparse
from datetime import datetime, timezone
import gzip
import hashlib
import json
import math
from pathlib import Path

EQUITY = ["StockholdersEquity"]
PREFERRED = ["PreferredStockIncludingAdditionalPaidInCapitalNetOfDiscount",
             "PreferredStockIncludingAdditionalPaidInCapital",
             "PreferredStockValueOutstanding", "PreferredStockValue"]
INTANGIBLE_TOTAL = ["IntangibleAssetsNetIncludingGoodwill"]
OTHER_INTANGIBLES = ["IntangibleAssetsNetExcludingGoodwill"]
EARNINGS = ["NetIncomeLossAvailableToCommonStockholdersBasic"]


class Unavailable(ValueError):
    pass


def fact(tags, names, unit, accession, end, start=None):
    for name in names:
        for row in tags.get(name, {}).get("units", {}).get(unit, []):
            if row.get("accn") == accession and row.get("end") == end and (start is None or row.get("start") == start):
                if isinstance(row.get("val"), (float, int)) and math.isfinite(row["val"]):
                    return {"value": row["val"], "tag": name}
    return None


def tangible_equity(tags, accession, end):
    equity = fact(tags, EQUITY, "USD", accession, end)
    preferred = fact(tags, PREFERRED, "USD", accession, end)
    intangible = fact(tags, INTANGIBLE_TOTAL, "USD", accession, end)
    if intangible is None:
        goodwill = fact(tags, ["Goodwill"], "USD", accession, end)
        other = fact(tags, OTHER_INTANGIBLES, "USD", accession, end)
        if goodwill is not None and other is not None:
            intangible = {"value": goodwill["value"] + other["value"], "tags": [goodwill["tag"], other["tag"]]}
    if equity is None or preferred is None or intangible is None:
        raise Unavailable("Complete preferred stock and intangible balances are unavailable in the filing.")
    value = equity["value"] - preferred["value"] - intangible["value"]
    if value <= 0:
        raise Unavailable("Tangible common equity is not positive.")
    return value, {"equity": equity, "preferred": preferred, "intangibles": intangible}


def filing_rows(catalog, cutoff):
    recent = catalog["filings"]["recent"]
    rows = []
    for i, form in enumerate(recent["form"]):
        if form not in ("10-K", "10-Q"):
            continue
        accepted = datetime.fromisoformat(recent["acceptanceDateTime"][i].replace("Z", "+00:00"))
        if accepted < cutoff:
            rows.append({"form": form, "period": recent["reportDate"][i], "accession": recent["accessionNumber"][i],
                         "accepted": accepted.isoformat()})
    return sorted(rows, key=lambda x: (x["period"], x["accepted"]), reverse=True)


def read_checked(public, capture, path):
    info = capture["files"].get(path)
    if not info or "sha256" not in info:
        raise Unavailable(f"Public source unavailable: {path}.")
    raw = gzip.decompress((public / path).read_bytes())
    if hashlib.sha256(raw).hexdigest() != info["sha256"]:
        raise ValueError(f"Public capture digest mismatch: {path}")
    return json.loads(raw)


def annual_filings(tags, session):
    """Find original annual filings, excluding interim facts repeated in a 10-K."""
    annual_candidates = {}
    for item in tags.get("NetIncomeLossAvailableToCommonStockholdersBasic", {}).get("units", {}).get("USD", []):
        period, start, filed = item.get("end", ""), item.get("start", ""), item.get("filed", "")
        if item.get("form") != "10-K" or not period.endswith("-12-31") or start != period[:4] + "-01-01" or filed >= session:
            continue
        row = {"form": "10-K", "period": period, "accession": item["accn"], "filed": filed}
        previous = annual_candidates.get(period)
        if previous is None or (filed, item["accn"]) < (previous["filed"], previous["accession"]):
            annual_candidates[period] = row
    return sorted(annual_candidates.values(), key=lambda x: x["period"], reverse=True)[:4]


def bank_row(roster, public, capture, cutoff, catalog):
    ticker, cik = roster["ticker"], roster["cik"]
    facts = read_checked(public, capture, f"facts/{cik}.json.gz").get("facts", {})
    if "us-gaap" not in facts:
        raise Unavailable("SEC company facts are unavailable.")
    chart_response = read_checked(public, capture, f"chart/{ticker}.json.gz").get("chart", {})
    results = chart_response.get("result") or []
    if len(results) != 1 or not results[0].get("timestamp"):
        raise Unavailable("The public market history is unavailable.")
    chart = results[0]
    if chart["meta"]["symbol"] != ticker or chart["meta"]["currency"] != "USD":
        raise Unavailable("The public quote identity or currency is inconsistent.")
    session = capture["formation"]
    observations = [(datetime.fromtimestamp(ts, timezone.utc).date().isoformat(), price, volume)
                    for ts, price, volume in zip(chart.get("timestamp", []), chart["indicators"]["quote"][0].get("close", []),
                                                 chart["indicators"]["quote"][0].get("volume", []))]
    quotes = [(price, volume) for day, price, volume in observations
              if day == session and isinstance(price, (int, float)) and math.isfinite(price) and price > 0
              and isinstance(volume, (int, float)) and volume > 0]
    if len(quotes) != 1:
        raise Unavailable("A single completed, positive-volume formation close is unavailable.")
    filings = filing_rows(catalog, cutoff)
    if not filings:
        raise Unavailable("A timely periodic filing is unavailable.")
    current = filings[0]
    tags = facts["us-gaap"]
    equity, equity_inputs = tangible_equity(tags, current["accession"], current["period"])
    shares = fact(tags, ["CommonStockSharesOutstanding"], "shares", current["accession"], current["period"])
    share_date = current["period"]
    if shares is None:
        candidates = [v for v in facts.get("dei", {}).get("EntityCommonStockSharesOutstanding", {}).get("units", {}).get("shares", [])
                      if v.get("accn") == current["accession"] and current["period"] <= v.get("end", "") <= session]
        if candidates:
            latest = max(candidates, key=lambda x: x["end"])
            shares = {"value": latest["val"], "tag": "EntityCommonStockSharesOutstanding"}
            share_date = latest["end"]
    if not shares or shares["value"] <= 0:
        raise Unavailable("A share count associated with the latest filing is unavailable.")
    splits = chart.get("events", {}).get("splits", {}).values()
    factor = 1.0
    for split in splits:
        split_day = datetime.fromtimestamp(split["date"], timezone.utc).date().isoformat()
        if share_date < split_day <= session:
            numerator, denominator = split.get("numerator"), split.get("denominator")
            if not numerator or not denominator or numerator <= 0 or denominator <= 0:
                raise Unavailable("Share split terms are unavailable.")
            factor *= numerator / denominator
    # The source chart must span the share-count date so no split is missed.
    if not observations or min(row[0] for row in observations) > share_date:
        raise Unavailable("The market history does not span the filing share-count date.")
    adjusted_shares = shares["value"] * factor
    # Company Facts includes older original 10-K accessions even when the
    # submissions endpoint has moved them into archival shards.
    annuals = annual_filings(tags, session)
    if len(annuals) < 4:
        raise Unavailable("Four annual filings are required for the three-year return average.")
    years = [int(f["period"][:4]) for f in annuals]
    if any(a - b != 1 for a, b in zip(years, years[1:])):
        raise Unavailable("Consecutive annual filings are unavailable.")
    equity_history = [tangible_equity(tags, f["accession"], f["period"])[0] for f in annuals]
    returns = []
    for index, filing in enumerate(annuals[:3]):
        start = filing["period"][:4] + "-01-01"
        income = fact(tags, EARNINGS, "USD", filing["accession"], filing["period"], start)
        if income is None:
            raise Unavailable("Annual earnings attributable to common stockholders are unavailable.")
        returns.append(income["value"] / ((equity_history[index] + equity_history[index + 1]) / 2))
    return {"ticker": ticker, "cik": cik, "securityId": roster["securityId"],
            "formation": {"date": session, "close": quotes[0][0]},
            "financialPeriod": current["period"], "accession": current["accession"], "filingAcceptedAt": current["accepted"],
            "tangibleBookPerShare": equity / adjusted_shares,
            "normalizedReturnOnTangibleEquity": sum(returns) / len(returns), "payoutRatio": 0.45,
            "inputEvidence": {"tangibleEquity": equity_inputs, "shareCount": shares, "shareDate": share_date,
                              "splitFactor": factor, "annualReturns": returns, "annualFilings": annuals}}


def build(packet):
    roster = json.loads((packet / "roster.json").read_text())
    public = packet / "public"
    capture = json.loads((public / "capture.json").read_text())
    cutoff = datetime.fromisoformat(capture["cutoffUtc"].replace("Z", "+00:00"))
    rows, unavailable, unclassified = [], [], []
    for entry in roster:
        identity = {"ticker": entry["ticker"], "cik": entry["cik"], "securityId": entry["securityId"]}
        try:
            catalog = read_checked(public, capture, f"catalogs/{entry['cik']}.json.gz")
        except Unavailable as error:
            unclassified.append(identity | {"reason": str(error)})
            continue
        sic = int(catalog.get("sic") or 0)
        if not (6020 <= sic <= 6036 or sic == 6712):
            continue
        try:
            rows.append(bank_row(entry, public, capture, cutoff, catalog))
        except Unavailable as error:
            unavailable.append(identity | {"reason": str(error)})
    return {"schemaVersion": 1, "formation": capture["formation"], "cutoffUtc": capture["cutoffUtc"],
            "source": "SEC company facts, submissions, and Yahoo chart",
            "captureSha256": hashlib.sha256((public / "capture.json").read_bytes()).hexdigest(),
            "rows": rows, "unavailable": unavailable, "unclassified": unclassified}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = build(args.packet)
    args.output.write_text(json.dumps(data, indent=2) + "\n")
    print(f"Built {len(data['rows'])} bank inputs; {len(data['unavailable'])} issuers unavailable.")
