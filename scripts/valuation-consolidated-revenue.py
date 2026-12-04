"""Verify the consolidated top line used with operating income."""
from collections import defaultdict
import math


def competing_revenue_facts(tree, filing, periods, revenue_tags):
    """Check both selected spans for a different top-line candidate in the same filing."""
    spans = {(p["start"], p["end"]): p["revenue"] for p in (periods["current"], periods["prior"])}
    for tag in revenue_tags:
        for fact in tree.get(tag, {}).get("units", {}).get("USD", []):
            if fact["accn"] != filing["accession"]:
                continue
            expected = spans.get((fact.get("start"), fact["end"]))
            if expected is not None and fact["val"] != expected:
                return True
    return False


def consolidated_statement_revenue(periods, links, reported, revenue_tags, root_tag):
    if not periods:
        return None
    xlink = "{http://www.w3.org/1999/xlink}"
    root = "us-gaap_" + root_tag
    top_lines = set()
    for link in links:
        names = {loc.get(xlink + "label"): loc.get(xlink + "href", "").split("#")[-1]
                 for loc in link.findall("{*}loc")}
        children = defaultdict(set)
        for arc in link.findall("{*}calculationArc"):
            parent, child = (names.get(arc.get(xlink + end)) for end in ("from", "to"))
            try:
                weight = float(arc.get("weight", ""))
            except ValueError:
                return None
            if not parent or not child or not math.isfinite(weight):
                return None
            children[parent].add((child, weight))
        if root not in children:
            continue

        # Stop at the first revenue subtotal. Revenue from contracts, for example,
        # can exclude commodity or lease revenue included in its parent.
        pending = [(root, 1, set())]
        totals = []
        while pending:
            tag, weight, ancestors = pending.pop()
            local = tag.partition("_")[2].lower()
            if tag in ancestors:
                return None
            if tag.startswith("us-gaap_") and tag[8:] in revenue_tags:
                # A revenue component beneath an unknown issuer subtotal cannot
                # establish the total, even when it is the only standard tag.
                if ancestors - {root, "us-gaap_OperatingIncomeLoss", "us-gaap_GrossProfit"}:
                    return None
                totals.append((tag, weight))
            elif weight > 0 and (local.endswith("revenue") or local.startswith(("revenue", "sales", "netsales"))):
                # A separately added revenue stream makes a single component insufficient.
                return None
            else:
                pending.extend((child, weight * edge, ancestors | {tag}) for child, edge in children[tag])
        if len(totals) != 1 or totals[0][1] != 1:
            return None
        top_lines.add(totals[0][0])

    if len(top_lines) != 1:
        return None
    label, = top_lines
    result = {**periods, "revenueTag": label.removeprefix("us-gaap_")}
    for term in ("current", "prior"):
        span = periods[term]
        values = {value for value, _ in reported.get((label, (span["start"], span["end"])), ())}
        if len(values) != 1:
            return None
        value, = values
        if not math.isfinite(value) or value <= 0:
            return None
        result[term] = {**span, "revenue": value}
    return result
