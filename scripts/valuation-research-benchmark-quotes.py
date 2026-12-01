"""Original quote parsing helpers for public benchmark normalization."""

from datetime import datetime, timezone
from decimal import Decimal
import json


def study_date(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).date().isoformat()


def series(raw, spec):
    ticker, currency, exchange = spec["ticker"], "USD", spec["exchange"]
    chart = json.loads(raw, parse_float=Decimal)["chart"]
    result, = chart["result"]
    meta = result["meta"]
    expected = (ticker, currency, exchange, "1d", "America/New_York")
    if (meta["symbol"], meta["currency"], meta["exchangeName"], meta["dataGranularity"],
            meta["exchangeTimezoneName"]) != expected or chart["error"] is not None:
        raise ValueError(f"Unexpected closing series for {ticker}")
    actions = result.get("events", {})
    splits = {study_date(row["date"]): row["splitRatio"] for row in actions.get("splits", {}).values()}
    if (set(actions) - {"dividends", "splits"} or splits != spec.get("vendorSplitFlags", {}) or
            len(splits) != len(actions.get("splits", {}))):
        raise ValueError(f"Unexpected vendor share events for {ticker}")
    factor, expires = Decimal(spec.get("vendorBasisFactor", "1")), spec.get("vendorBasisBefore", "9999-12-31")
    quote, = result["indicators"]["quote"]
    sessions = [study_date(timestamp) for timestamp in result["timestamp"]]
    if len(sessions) != len(set(sessions)) or not len(sessions) == len(quote["close"]) == len(quote["volume"]):
        raise ValueError(f"Unaligned market observations for {ticker}")
    prices = {day: (Decimal(close) * (factor if day < expires else 1)).quantize(Decimal("0.01"))
              for day, close, volume in zip(sessions, quote["close"], quote["volume"]) if close and close > 0 and volume and volume > 0}
    cash = {study_date(row["date"]): Decimal(row["amount"]) for row in actions.get("dividends", {}).values()}
    if len(cash) != len(actions.get("dividends", {})) or any(amount <= 0 for amount in cash.values()):
        raise ValueError(f"Invalid dividends for {ticker}")
    return prices, {day: amount * (factor if day < expires else 1) for day, amount in cash.items()}


def session(date):
    return datetime.strptime(date, "%m/%d/%Y").date().isoformat()


def usd(text):
    return Decimal(text.removeprefix("$").replace(",", ""))
