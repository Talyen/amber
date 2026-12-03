"""Match the daily market price to the diluted share units in the filing."""
from datetime import datetime
from decimal import Decimal
import math
from zoneinfo import ZoneInfo

ZONE = ZoneInfo("America/New_York")


def previous_quote(previous, ticker, issuer, security, filing, report_end, splits):
    """Match a quote to the exact security and filing from a prior publication."""
    if not previous or (previous.get("ticker"), previous.get("issuerId"), previous.get("securityId")) != (
            ticker, issuer, security):
        return None
    if previous.get("filing") != filing or previous.get("comparablePeriods", {}).get("current", {}).get("end") != report_end:
        return None
    if previous.get("dilutedShareEvidence", {}).get("splitEvidence", []) != list(splits):
        return None
    price = previous.get("priceUsdPerShare")
    return float(price) if isinstance(price, (int, float)) and math.isfinite(price) and price > 0 else None


def price_mark(document, ticker, exchange, day, report_end, splits=(), previous_price=None):
    if not document or not document.get("chart", {}).get("result"):
        return None, "matching-daily-price-unavailable"
    chart, = document["chart"]["result"]
    meta = chart["meta"]
    if (meta.get("symbol") != ticker or meta.get("currency") != "USD" or meta.get("instrumentType") != "EQUITY"
            or meta.get("exchangeTimezoneName") != "America/New_York"
            or meta.get("exchangeName") not in ({"NMS", "NGM", "NCM"} if exchange == "Nasdaq" else {"NYQ"})):
        return None, "daily-price-or-exchange-identity-conflict"
    def session(value):
        return datetime.fromtimestamp(value, ZONE).date().isoformat()
    quote = chart["indicators"]["quote"][0]
    closes = quote.get("close", [])
    volumes = quote.get("volume", [])
    marks = {}
    for i, timestamp in enumerate(chart.get("timestamp", [])):
        if i < len(closes):
            marks[session(timestamp)] = (closes[i], volumes[i] if i < len(volumes) else None)
    value, volume = marks.get(day, (None, None))
    current_price = isinstance(value, (float, int)) and math.isfinite(value) and value > 0
    if not current_price and previous_price is None:
        return None, "same-session-price-unavailable"
    observed = []
    for event in chart.get("events", {}).get("splits", {}).values():
        effective = session(event["date"])
        if report_end < effective <= day:
            if not event.get("denominator", 0) > 0 or not event.get("numerator", 0) > 0:
                return None, "filed-share-basis-needs-reconciliation"
            observed.append((effective, event["numerator"] / event["denominator"]))
    if (not marks or min(marks) > report_end
            or sorted(observed) != sorted((event["effective"], event["newPerOld"]) for event in splits)):
        return None, "filed-share-basis-needs-reconciliation"
    if not current_price:
        value = previous_price
    elif not isinstance(volume, (float, int)) or not math.isfinite(volume) or volume <= 0:
        if (previous_price is None or Decimal(str(value)).quantize(Decimal("0.01")) !=
                Decimal(str(previous_price)).quantize(Decimal("0.01"))):
            return None, "same-session-price-unavailable"
    if not isinstance(value, (float, int)) or not math.isfinite(value) or value <= 0:
        return None, "same-session-price-unavailable"
    return float(Decimal(str(value)).quantize(Decimal("0.01"))), None


def share_unit_evidence(tree, filing, periods, shares):
    """Verify a common presentation scale using both periods' filed diluted EPS."""
    def amount(tag, unit, span):
        rows = [fact for fact in tree.get(tag, {}).get("units", {}).get(unit, [])
                if fact["accn"] == filing["accession"] and fact["filed"] == filing["filed"]
                and (fact.get("start"), fact["end"]) == (span["start"], span["end"])]
        values = {fact["val"] for fact in rows}
        return values

    candidates = {1000, 1_000_000}
    receipts = {}
    for term in ("current", "prior"):
        span = periods[term]
        eps_values = amount("EarningsPerShareDiluted", "USD/shares", span)
        numerator_tag = "NetIncomeLossAvailableToCommonStockholdersDiluted"
        earnings_values = amount(numerator_tag, "USD", span)
        if not earnings_values:
            numerator_tag = "NetIncomeLoss"
            earnings_values = amount(numerator_tag, "USD", span)
        if len(eps_values) != 1 or len(earnings_values) != 1:
            return None
        eps, numerator = eps_values.pop(), earnings_values.pop()
        if abs(eps) < 0.10 or not shares[term]:
            return None
        candidates = {scale for scale in candidates
                      if abs(numerator / (shares[term] * scale) - eps) <= 0.00501}
        receipts[term] = {"reportedShares": shares[term], "dilutedEps": eps,
                          "earningsUsd": numerator, "earningsTag": numerator_tag}
    if len(candidates) == 1:
        return {"scale": candidates.pop(), "periods": receipts}
    return None
