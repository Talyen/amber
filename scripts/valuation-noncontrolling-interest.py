"""Leave outside owners' profit out of the operating income a share price buys."""

import math

INCOME, PARENT, OUTSIDE = "ProfitLoss", "NetIncomeLoss", "NetIncomeLossAttributableToNoncontrollingInterest"
MAXIMUM_SHARE = 0.95
# Ordinary option and convertible dilution stays well below this multiple of basic shares.
EXCHANGED_UNITS = 1.25


def span_value(facts, tag, period, filing):
    """Read one exact span from the valued filing, or from the latest filing before it."""
    rows = [row for row in facts.get(tag, {}).get("units", {}).get("USD", [])
            if (row.get("start"), row["end"]) == (period["start"], period["end"]) and row["filed"] <= filing["filed"]]
    own = {row["val"] for row in rows if row["accn"] == filing["accession"]}
    if own:
        return own.pop() if len(own) == 1 else None
    return max(rows, key=lambda row: row["filed"])["val"] if rows else None


def outside_share(facts, period, filing):
    total, parent, tagged = (span_value(facts, tag, period, filing) for tag in (INCOME, PARENT, OUTSIDE))
    outside = total - parent if total is not None and parent is not None else tagged
    if outside is None:
        return None
    base = max(total if total is not None else period["operatingIncome"], period["operatingIncome"])
    return min(MAXIMUM_SHARE, max(0, outside / base)) if base > 0 else 0


def parent_operating_income(facts, periods, filing):
    """Return periods holding only the parent's operating income, with the shares removed, or None without a change."""
    shares = {key: outside_share(facts, periods[key], filing) for key in ("current", "prior")}
    if None in shares.values() or not any(shares.values()):
        return None
    adjusted = {key: {**periods[key], "operatingIncome": periods[key]["operatingIncome"] * (1 - share)}
                for key, share in shares.items()}
    return {**periods, **adjusted}, shares


def filed_basic_shares(facts, period, filing):
    rows = facts.get("WeightedAverageNumberOfSharesOutstandingBasic", {}).get("units", {}).get("shares", [])
    values = {row["val"] for row in rows if row["accn"] == filing["accession"]
              and (row.get("start"), row["end"]) == (period["start"], period["end"])}
    return values.pop() if len(values) == 1 and min(values) > 0 else None


def parent_basis(facts, periods, share_counts, filing):
    """Put operating income and shares on the parent's basis.

    Some diluted counts assume outside owners exchange their units for listed shares. Those shares already carry
    the outside profit, so removing it as well would count it twice.
    """
    result = parent_operating_income(facts, periods, filing)
    if result is None:
        return periods, share_counts, None
    adjusted, shares = result
    evidence = {"outsideShare": shares, "reportedOperatingIncome": {key: periods[key]["operatingIncome"] for key in shares}}
    scale = share_counts.get("splitScale", 1) * share_counts.get("unitEvidence", {}).get("scale", 1)
    basic = {key: filed_basic_shares(facts, periods[key], filing) for key in shares}
    converted = [key for key in shares if shares[key] and basic[key]
                 and share_counts[key] > EXCHANGED_UNITS * basic[key] * scale]
    if len(converted) == 2:
        return periods, share_counts, None
    if converted:
        key, = converted
        share_counts = {**share_counts, key: basic[key] * scale}
        share_counts["logShareGrowth"] = math.log(share_counts["current"] / share_counts["prior"])
        evidence["basicSharesUsed"] = key
    return adjusted, share_counts, evidence
