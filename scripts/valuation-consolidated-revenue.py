"""Verify the top line paired with reconstructed operating income."""
from collections import defaultdict
import math


def consolidated_statement_revenue(periods, links, reported, revenue_tags, pretax_tag):
    if not periods:
        return None
    xlink = "{http://www.w3.org/1999/xlink}"
    root = "us-gaap_" + pretax_tag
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
            if tag in ancestors:
                return None
            if tag.startswith("us-gaap_") and tag[8:] in revenue_tags:
                totals.append((tag, weight))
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
