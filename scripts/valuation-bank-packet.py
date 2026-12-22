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
             "PreferredStockValueOutstanding", "PreferredStockValue",
             "PreferredStockCarryingValue",
             "RedeemablePreferredStockCarryingAmount"]
COMMON_COMBINED = ["CommonStocksIncludingAdditionalPaidInCapital"]
COMMON_PAR = ["CommonStockValue"]
COMMON_APIC = ["AdditionalPaidInCapitalCommonStock", "AdditionalPaidInCapital"]
RETAINED_EARNINGS = ["RetainedEarningsAccumulatedDeficit"]
AOCI = ["AccumulatedOtherComprehensiveIncomeLossNetOfTax"]
TREASURY_STOCK = ["TreasuryStockCommonValue", "TreasuryStockValue"]
DISQUALIFYING_EQUITY_TAGS = [
    "OtherStockholdersEquity",
    "StockholdersEquityOther",
    "UnearnedESOPShares",
    "DeferredCompensationEquity",
    "CommonStockHeldInTrust",
    "AdditionalPaidInCapitalPreferredStock",
    "PreferredStockDiscountOnShares",
    "StockholdersEquityNoteSubscriptionsReceivable",
    "TreasuryStockPreferredValue",
]
PREFERRED_CORROBORATION_TAGS = [
    *PREFERRED,
    "DividendsPreferredStock",
    "DividendsPreferredStockCash",
    "PreferredStockDividendsAndOtherAdjustments",
    "PreferredStockDividendsIncomeStatementImpact",
    "PaymentsOfDividendsPreferredStockAndPreferenceStock",
    "PreferredStockLiquidationPreferenceValue",
    "PreferredStockRedemptionAmount",
    "PaymentsForRepurchaseOfPreferredStockAndPreferenceStock",
    "PaymentsForRepurchaseOfRedeemablePreferredStock",
]
INTANGIBLE_TOTAL = ["IntangibleAssetsNetIncludingGoodwill"]
OTHER_INTANGIBLES = ["IntangibleAssetsNetExcludingGoodwill"]
FINITE_INTANGIBLES = ["FiniteLivedIntangibleAssetsNet"]
INDEFINITE_INTANGIBLES = ["IndefiniteLivedIntangibleAssetsExcludingGoodwill"]
EARNINGS = ["NetIncomeLossAvailableToCommonStockholdersBasic"]
COMMON_DIVIDENDS = ["PaymentsOfDividendsCommonStock"]
COMMON_BUYBACKS = ["PaymentsForRepurchaseOfCommonStock"]
DEFAULT_PAYOUT_RATIO = 0.45
# Intangible balances printed in the tangible common equity table of filings that leave
# them untagged. Keyed by issuer and accession, so a filing without a reviewed entry
# keeps the ordinary tag requirements.
VERIFIED_INTANGIBLES = json.loads(
    (Path(__file__).resolve().parents[1] / "src/data/verified-bank-intangibles.json").read_text())


class Unavailable(ValueError):
    pass


def fact(tags, names, unit, accession, end, start=None):
    for name in names:
        values = {row["val"] for row in tags.get(name, {}).get("units", {}).get(unit, [])
                  if row.get("accn") == accession and row.get("end") == end and row.get("start") == start
                  and type(row.get("val")) in (int, float) and math.isfinite(row["val"])}
        if len(values) == 1:
            return {"value": values.pop(), "tag": name}
        if values:
            return None
    return None


def has_any_fact(tags, names, unit, accession, end):
    for name in names:
        for row in tags.get(name, {}).get("units", {}).get(unit, []):
            if row.get("accn") == accession and row.get("end") == end and row.get("start") is None:
                return True
    return False


def has_preferred_corroboration(tags):
    for name in PREFERRED_CORROBORATION_TAGS:
        for row in tags.get(name, {}).get("units", {}).get("USD", []):
            val = row.get("val")
            if type(val) in (int, float) and math.isfinite(val) and val > 0:
                return True
    return False


def reconcile_preferred_equity(tags, equity, accession, end):
    """Derive preferred stock from StockholdersEquity minus common equity components when unambiguous."""
    if has_any_fact(tags, DISQUALIFYING_EQUITY_TAGS, "USD", accession, end):
        return None
    retained = fact(tags, RETAINED_EARNINGS, "USD", accession, end)
    aoci = fact(tags, AOCI, "USD", accession, end)
    if retained is None or aoci is None:
        return None
    combined_common = fact(tags, COMMON_COMBINED, "USD", accession, end)
    component_tags = []
    if combined_common is not None:
        if has_any_fact(tags, COMMON_PAR + COMMON_APIC, "USD", accession, end):
            return None
        common_total = combined_common["value"]
        component_tags.append(combined_common["tag"])
    else:
        common_par = fact(tags, COMMON_PAR, "USD", accession, end)
        common_apic = fact(tags, COMMON_APIC, "USD", accession, end)
        if common_par is None or common_apic is None:
            return None
        common_total = common_par["value"] + common_apic["value"]
        component_tags.extend([common_par["tag"], common_apic["tag"]])
    treasury = fact(tags, TREASURY_STOCK, "USD", accession, end)
    treasury_value = 0
    if treasury is not None:
        if treasury["value"] < 0:
            return None
        treasury_value = treasury["value"]
        component_tags.append(treasury["tag"])
    elif has_any_fact(tags, TREASURY_STOCK, "USD", accession, end):
        return None
    common_equity = common_total + retained["value"] + aoci["value"] - treasury_value
    residual = equity["value"] - common_equity
    if residual < 0 or residual >= equity["value"]:
        return None
    if residual > 0 and not has_preferred_corroboration(tags):
        return None
    component_tags.extend([retained["tag"], aoci["tag"]])
    return {
        "value": residual,
        "derivedFrom": "stockholders-equity-minus-common-components",
        "tags": [equity["tag"], *component_tags],
    }


def verified_intangibles(tags, cik, accession, end):
    """Use reviewed balances only while the filing's tagged goodwill still agrees with them."""
    entry = VERIFIED_INTANGIBLES.get(cik, {}).get(accession)
    if entry is None or entry["periodEnd"] != end:
        return None
    goodwill = fact(tags, ["Goodwill"], "USD", accession, end)
    if goodwill is None or goodwill["value"] != entry["goodwillUsd"]:
        return None
    return {"value": entry["goodwillUsd"] + entry["otherIntangiblesUsd"], "tags": [goodwill["tag"]],
            "otherIntangiblesUsd": entry["otherIntangiblesUsd"], "source": entry["source"]}


def tangible_equity(tags, accession, end, cik=None):
    equity = fact(tags, EQUITY, "USD", accession, end)
    preferred = fact(tags, PREFERRED, "USD", accession, end)
    if preferred is None and equity is not None:
        preferred = reconcile_preferred_equity(tags, equity, accession, end)
    intangible = verified_intangibles(tags, cik, accession, end) or fact(tags, INTANGIBLE_TOTAL, "USD", accession, end)
    if intangible is None:
        goodwill = fact(tags, ["Goodwill"], "USD", accession, end)
        other = fact(tags, OTHER_INTANGIBLES, "USD", accession, end)
        if goodwill is not None and other is not None:
            intangible = {"value": goodwill["value"] + other["value"], "tags": [goodwill["tag"], other["tag"]]}
        elif goodwill is not None:
            finite = fact(tags, FINITE_INTANGIBLES, "USD", accession, end)
            indefinite = fact(tags, INDEFINITE_INTANGIBLES, "USD", accession, end)
            if finite is not None and indefinite is not None:
                intangible = {
                    "value": goodwill["value"] + finite["value"] + indefinite["value"],
                    "tags": [goodwill["tag"], finite["tag"], indefinite["tag"]],
                }
            elif finite is not None and not has_any_fact(tags, INDEFINITE_INTANGIBLES, "USD", accession, end):
                intangible = {
                    "value": goodwill["value"] + finite["value"],
                    "tags": [goodwill["tag"], finite["tag"]],
                }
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


def historical_payout(periods):
    """Measure common cash distributions against common earnings over the same three fiscal years."""
    if len(periods) == 3 and all(p["commonDividendsPaidUsd"] is not None and p["commonDividendsPaidUsd"] >= 0
                                 for p in periods):
        earned = sum(p["commonEarningsUsd"] for p in periods)
        paid = sum(p["commonDividendsPaidUsd"] for p in periods)
        if earned > 0 and paid <= earned:
            return paid / earned, "three-year-common-dividends-paid"
    return DEFAULT_PAYOUT_RATIO, "default"


def bank_row(roster, public, capture, cutoff, catalog):
    ticker, cik = roster["ticker"], roster["cik"]
    facts = read_checked(public, capture, f"facts/{cik}.json.gz").get("facts", {})
    chart_response = read_checked(public, capture, f"chart/{ticker}.json.gz").get("chart", {})
    return bank_inputs(roster, facts, chart_response, capture["formation"], cutoff, catalog)


def bank_inputs(roster, facts, chart_response, session, cutoff, catalog):
    ticker, cik = roster["ticker"], roster["cik"]
    if "us-gaap" not in facts:
        raise Unavailable("SEC company facts are unavailable.")
    results = chart_response.get("result") or []
    if len(results) != 1 or not results[0].get("timestamp"):
        raise Unavailable("The public market history is unavailable.")
    chart = results[0]
    if chart["meta"]["symbol"] != ticker or chart["meta"]["currency"] != "USD":
        raise Unavailable("The public quote identity or currency is inconsistent.")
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
    equity, equity_inputs = tangible_equity(tags, current["accession"], current["period"], cik)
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
    equity_history = [tangible_equity(tags, f["accession"], f["period"], cik)[0] for f in annuals]
    returns = []
    payout_periods = []
    for index, filing in enumerate(annuals[:3]):
        start = filing["period"][:4] + "-01-01"
        income = fact(tags, EARNINGS, "USD", filing["accession"], filing["period"], start)
        if income is None:
            raise Unavailable("Annual earnings attributable to common stockholders are unavailable.")
        dividend = fact(tags, COMMON_DIVIDENDS, "USD", filing["accession"], filing["period"], start)
        buyback = fact(tags, COMMON_BUYBACKS, "USD", filing["accession"], filing["period"], start)
        payout_periods.append({"accession": filing["accession"], "periodEnd": filing["period"],
                               "commonDividendsPaidUsd": dividend["value"] if dividend else None,
                               "commonBuybacksUsd": buyback["value"] if buyback else None,
                               "commonEarningsUsd": income["value"]})
        returns.append(income["value"] / ((equity_history[index] + equity_history[index + 1]) / 2))
    payout, payout_source = historical_payout(payout_periods)
    return {"ticker": ticker, "cik": cik, "securityId": roster["securityId"],
            "formation": {"date": session, "close": quotes[0][0]},
            "financialPeriod": current["period"], "accession": current["accession"], "filingAcceptedAt": current["accepted"],
            "tangibleBookPerShare": equity / adjusted_shares,
            "normalizedReturnOnTangibleEquity": sum(returns) / len(returns), "payoutRatio": payout,
            "inputEvidence": {"tangibleEquity": equity_inputs, "shareCount": shares, "shareDate": share_date,
                              "splitFactor": factor, "annualReturns": returns, "annualFilings": annuals,
                              "payoutSource": payout_source, "payoutPeriods": payout_periods}}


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
