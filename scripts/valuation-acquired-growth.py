"""Flag reported growth that follows a material business acquisition."""

from datetime import date, timedelta
import json
from pathlib import Path

REGISTRATION = Path(__file__).resolve().parents[1] / "research/valuation/fair-value-acquired-growth-registration.json"
THRESHOLD = json.loads(REGISTRATION.read_bytes())["threshold"]
CASH_PAID = ("PaymentsToAcquireBusinessesNetOfCashAcquired", "PaymentsToAcquireBusinessesGross")


def days_between(earlier, later):
    return (date.fromisoformat(later) - date.fromisoformat(earlier)).days


def reported(facts, tag, filed):
    """Return one value per span, preferring the latest filing available by the valuation filing date."""
    spans = {}
    for fact in sorted(facts.get(tag, {}).get("units", {}).get("USD", []), key=lambda item: item["filed"]):
        if fact["filed"] <= filed:
            spans[fact.get("start"), fact["end"]] = fact["val"]
    return spans


def balance(facts, tag, end, filed):
    """Return the balance on or within a week of a fiscal period end."""
    matches = [(abs(days_between(day, end)), value) for (start, day), value in reported(facts, tag, filed).items()
               if start is None and abs(days_between(day, end)) <= 7]
    return min(matches)[1] if matches else None


def trailing_cash_paid(facts, tag, end, filed):
    """Bridge annual and year-to-date cash flow into the twelve months ending at `end`."""
    flows = [(days_between(start, day) + 1, start, day, value)
             for (start, day), value in reported(facts, tag, filed).items() if start is not None]
    annuals = [flow for flow in flows if 345 <= flow[0] <= 385]
    for _, _, day, value in annuals:
        if abs(days_between(day, end)) <= 7:
            return value
    year = max((flow for flow in annuals if 0 < days_between(flow[2], end) <= 300), key=lambda flow: flow[2], default=None)
    # A cash-flow line is normally omitted when a period had no acquisition.
    latest = max((flow for flow in flows if flow[0] < 345 and abs(days_between(flow[2], end)) <= 7), default=None)
    if year is None:
        return latest[3] if latest else None
    elapsed = days_between(year[2], end)
    earlier = max((flow for flow in flows if abs(days_between(flow[1], year[1])) <= 7
                   and abs(flow[0] - elapsed) <= 10), default=None)
    current = latest[3] if latest and abs(latest[0] - elapsed) <= 10 else 0
    return current + year[3] - (earlier[3] if earlier else 0)


def deal_inside_prior_period(facts, periods, filed):
    """Return evidence when a deal closed partway through the prior period, which then holds only part of its sales."""
    start = periods["prior"].get("start")
    if not start:
        return None
    opening = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
    assets = balance(facts, "Assets", opening, filed)
    after = balance(facts, "Goodwill", periods["prior"]["end"], filed)
    if not assets or assets <= 0 or after is None:
        return None
    increase = after - (balance(facts, "Goodwill", opening, filed) or 0)
    if increase / assets < THRESHOLD:
        return None
    return {"from": opening, "through": periods["current"]["end"], "priorTotalAssetsUsd": assets,
            "goodwillIncreaseUsd": increase, "cashPaidForBusinessesUsd": None,
            "shareOfPriorAssets": increase / assets, "insidePriorPeriod": True}


def acquired_growth(facts, periods, filed):
    """Return dated evidence when an acquisition is material to the year-over-year comparison."""
    return deal_after_prior_period(facts, periods, filed) or deal_inside_prior_period(facts, periods, filed)


def deal_after_prior_period(facts, periods, filed):
    """Compare cash paid and goodwill added since the prior period with the assets held at its end."""
    end, before = periods["current"]["end"], periods["prior"]["end"]
    assets = balance(facts, "Assets", before, filed)
    if not assets or assets <= 0:
        return None
    goodwill = [balance(facts, "Goodwill", day, filed) for day in (end, before)]
    increase = goodwill[0] - (goodwill[1] or 0) if goodwill[0] is not None else None
    paid = next((value for tag in CASH_PAID if (value := trailing_cash_paid(facts, tag, end, filed)) is not None), None)
    share = max((value or 0) / assets for value in (increase, paid))
    if share < THRESHOLD:
        return None
    return {"from": before, "through": end, "priorTotalAssetsUsd": assets, "goodwillIncreaseUsd": increase,
            "cashPaidForBusinessesUsd": paid, "shareOfPriorAssets": share}
