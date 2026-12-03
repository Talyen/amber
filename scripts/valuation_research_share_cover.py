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


def one_common_class_with_debt(doc, issuer, ticker, exchange, allow_preferred=False):
    """Allow other 12(b) securities only when each is explicitly nonconvertible debt."""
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
    doc = ElementTree.fromstring(raw)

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
    verified_ancillary_debt = allow_ancillary_debt and one_common_class_with_debt(doc, issuer, ticker, exchange, allow_preferred)
    venue_matches = venues == {exchange} or verified_ancillary_debt
    if infer_us_exchange:
        venue_matches = (len(venues) == 1 and venues <= {"NASDAQ", "NYSE", "NYSEAMER"}) or verified_ancillary_debt
    titles = values("Security12bTitle")
    direct_single_class = symbols == {ticker} and (
        not require_direct_shares or (len(titles) == 1 and direct_common_share(next(iter(titles)))))
    symbol_matches = direct_single_class or verified_ancillary_debt
    status = "verified-single-class-cover" if (entities == {issuer} and valid_period and symbol_matches
                                               and venue_matches and len(share_records) == 1) else "cover-needs-review"
    return status, exact_period, sorted(symbols), sorted(venues), sorted(share_records)
