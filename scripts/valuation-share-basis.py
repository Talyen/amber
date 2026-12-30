"""Match the daily market price to the diluted share units in the filing."""
from datetime import datetime
from decimal import Decimal
import math
from xml.etree import ElementTree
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


def listed_class_shares(instance, issuer, ticker, filing, periods, tree):
    """Read a listed class's diluted shares when they already count every class as converted.

    The class qualifies only if consolidated net income divided by its diluted shares gives
    its own reported diluted EPS in both periods.
    """
    try:
        document = ElementTree.fromstring(instance)
    except (ElementTree.ParseError, TypeError):
        return None
    contexts = {}
    for context in document.findall("{*}context"):
        identifier = context.findtext("{*}entity/{*}identifier") or ""
        members = [(item.get("dimension", "").split(":")[-1], (item.text or "").strip())
                   for item in context.iter() if item.tag.endswith("}explicitMember")]
        if (identifier.isdigit() and int(identifier) == int(issuer) and len(members) == 1
                and members[0][0] == "StatementClassOfStockAxis"
                and not any(item.tag.endswith("}typedMember") for item in context.iter())):
            contexts[context.get("id")] = (members[0][1], context.findtext("{*}period/{*}startDate"),
                                           context.findtext("{*}period/{*}endDate"))
    listed = {contexts[item.get("contextRef")][0] for item in document.findall("{*}TradingSymbol")
              if item.get("contextRef") in contexts
              and (item.text or "").strip().upper().replace(".", "-") == ticker}
    if len(listed) > 1:
        return None
    if not listed:
        # A cover with one listed security usually names its symbol without a class.
        # Then the class whose own diluted EPS accounts for all net income is the only candidate.
        symbols = {(item.text or "").strip().upper().replace(".", "-") for item in document.findall("{*}TradingSymbol")
                   if item.get("contextRef") not in contexts}
        if ticker not in symbols:
            return None
        listed = {member for member, _, _ in contexts.values()}
    matches = [match for member in sorted(listed) if (match := class_receipts(document, contexts, member, filing, periods, tree))]
    if len(matches) != 1:
        return None
    member, receipts = matches[0]
    current, prior = receipts["current"]["reportedShares"], receipts["prior"]["reportedShares"]
    return {"accession": filing["accession"], "current": current, "prior": prior,
            "logShareGrowth": math.log(current / prior),
            "classEvidence": {"class": member, "periods": receipts}}


def class_receipts(document, contexts, member, filing, periods, tree):
    """Reconcile one class's diluted shares and EPS with consolidated net income in both periods."""
    def reported(tag, span):
        values = set()
        for item in document.findall("{*}" + tag):
            if contexts.get(item.get("contextRef")) != (member, span["start"], span["end"]):
                continue
            try:
                decimals = item.get("decimals")
                rounding = 0 if decimals in (None, "INF") else 0.5 * 10 ** -int(decimals)
                values.add((float(item.text), rounding))
            except (TypeError, ValueError, OverflowError):
                return None
        return values.pop() if len(values) == 1 else None

    receipts = {}
    for term in ("current", "prior"):
        span = periods[term]
        shares = reported("WeightedAverageNumberOfDilutedSharesOutstanding", span)
        eps = reported("EarningsPerShareDiluted", span)
        income = {row["val"] for row in tree.get("NetIncomeLoss", {}).get("units", {}).get("USD", [])
                  if row["accn"] == filing["accession"] and row["filed"] == filing["filed"]
                  and (row.get("start"), row["end"]) == (span["start"], span["end"])}
        if shares is None or eps is None or len(income) != 1 or shares[0] <= 0 or eps[0] < 0.10:
            return None
        earnings, = income
        tolerance = 0.00501 + eps[0] * shares[1] / shares[0]
        if abs(earnings / shares[0] - eps[0]) > tolerance:
            return None
        receipts[term] = {"reportedShares": shares[0], "dilutedEps": eps[0], "earningsUsd": earnings}
    return member, receipts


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
