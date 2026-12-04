"""Verify the original single-class SEC XBRL cover-page evidence."""

from datetime import date, timedelta
import re
from xml.etree import ElementTree


def reported_month(value):
    exact = date.fromisoformat(value)
    if exact.day <= 15:
        exact = exact.replace(day=1) - timedelta(days=1)
    return exact.isoformat()[:7]


def direct_common_share(title):
    return bool(re.match(r"^(?:class\s+[a-z0-9]+\s+)?(?:common\s+(?:stock|shares?)|ordinary\s+shares?)\b",
                         title.strip(), re.I))


def one_common_class_with_debt(doc, issuer, ticker, exchange, allow_preferred=False, *, by_context=None):
    """Allow other 12(b) securities only when each is explicitly nonconvertible debt."""
    if by_context is None:
        by_context = {node.get("id"): node for node in doc.findall("{*}context")}
    securities = {}
    for field in ("Security12bTitle", "TradingSymbol", "SecurityExchangeName"):
        for node in doc.findall("{*}" + field):
            context_id, value = node.get("contextRef"), (node.text or "").strip()
            context = by_context.get(context_id)
            if not context_id or not value or context is None or context.findtext("{*}entity/{*}identifier") != issuer:
                return False
            values = securities.setdefault(context_id, {}).setdefault(field, set())
            values.add(value)
    if not securities:
        return False
    common = []
    for security in securities.values():
        if set(security) != {"Security12bTitle", "TradingSymbol", "SecurityExchangeName"} or any(
                len(values) != 1 for values in security.values()):
            return False
        title, symbol, venue = (next(iter(security[field])) for field in ("Security12bTitle", "TradingSymbol", "SecurityExchangeName"))
        if direct_common_share(title):
            common.append((symbol, venue))
        elif (allow_preferred and re.search(r"\bpreferred\s+(?:stock|shares?)\b", title, re.I)
              and not re.search(r"\b(?:common\s+(?:stock|shares?)|warrants?|rights?|units?|notes?|debentures?|bonds?)\b", title, re.I)):
            # These claims are separate from the identified direct common class.
            # Diluted common-share financials and the independent capitalization
            # check are still required by the valuation pipeline.
            continue
        elif not re.fullmatch(
                r"\s*(?:[0-9]+(?:\.[0-9]+)?%\s+)?(?:(?:senior|junior|subordinated|guaranteed|global)\s+)*"
                r"(?:notes?|debentures?|bonds?)\s+due\s+"
                r"(?:(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+)?"
                r"(?:[0-9]{1,2},\s*)?[0-9]{4}\s*",
                title, re.I):
            return False
    return common == [(ticker, exchange)]


def verify_share_cover(raw, issuer, period_end, accepted_at, ticker, exchange, *, exact_date=False, infer_us_exchange=False,
                       allow_ancillary_debt=False, require_direct_shares=False, allow_preferred=False):
    doc = raw if isinstance(raw, ElementTree.Element) else ElementTree.fromstring(raw)

    def values(field):
        return {element.text.strip() for element in doc.findall("{*}" + field) if element.text}

    entities = values("EntityCentralIndexKey")
    periods = values("DocumentPeriodEndDate")
    exact_period = next(iter(periods)) if len(periods) == 1 else None
    valid_period = exact_period == period_end if exact_date else (
        exact_period is not None and reported_month(exact_period) == reported_month(period_end)
    )
    symbols = values("TradingSymbol")
    venues = values("SecurityExchangeName")
    by_context = {element.get("id"): element for element in doc.findall("{*}context")}
    share_units = {unit.get("id") for unit in doc.findall("{*}unit")
                   if (unit.findtext("{*}measure") or "").split(":")[-1] == "shares"}
    share_records = set()
    for element in doc.findall("{*}EntityCommonStockSharesOutstanding"):
        if element.get("unitRef") not in share_units:
            continue
        context = by_context.get(element.get("contextRef"))
        if context is None or context.find("{*}entity/{*}segment") is not None or context.find("{*}scenario") is not None:
            continue
        entity = context.findtext("{*}entity/{*}identifier")
        day = context.findtext("{*}period/{*}instant")
        amount = (element.text or "").strip()
        if entity != issuer or not day or not exact_period or not exact_period <= day <= accepted_at[:10]:
            continue
        if not re.fullmatch(r"[0-9]+", amount) or int(amount) <= 0:
            continue
        share_records.add((day, int(amount)))
    verified = entities == {issuer} and valid_period and len(share_records) == 1
    if verified:
        venue_matches = (len(venues) == 1 and venues <= {"NASDAQ", "NYSE", "NYSEAMER"}
                         if infer_us_exchange else venues == {exchange})
        verified = venue_matches and symbols == {ticker}
        if verified and require_direct_shares:
            titles = values("Security12bTitle")
            verified = len(titles) == 1 and direct_common_share(next(iter(titles)))
        if not verified and allow_ancillary_debt:
            verified = one_common_class_with_debt(doc, issuer, ticker, exchange, allow_preferred,
                                                  by_context=by_context)
    status = "verified-single-class-cover" if verified else "cover-needs-review"
    return status, exact_period, sorted(symbols), sorted(venues), sorted(share_records)
