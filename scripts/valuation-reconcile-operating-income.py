"""Recover filed operating income from the complete nonoperating reconciliation."""

from collections import defaultdict

PRETAX = "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"
NONOPERATING = "NonoperatingIncomeExpense"


def reconciled_operating_facts(fact_tree, filing):
    """Return synthetic facts only for uniquely matched, same-filing periods."""
    by_tag = {}
    for tag in (PRETAX, NONOPERATING):
        values = defaultdict(set)
        for fact in fact_tree.get(tag, {}).get("units", {}).get("USD", []):
            if (fact.get("accn") == filing["accession"] and fact.get("start")
                    and fact.get("filed") == filing["filed"]):
                values[(fact["start"], fact["end"])].add(fact["val"])
        by_tag[tag] = values
    facts = []
    for span, pretax in by_tag[PRETAX].items():
        nonoperating = by_tag[NONOPERATING].get(span, set())
        if len(pretax) != 1 or len(nonoperating) != 1:
            continue
        facts.append({
            "start": span[0], "end": span[1], "accn": filing["accession"],
            "filed": filing["filed"], "val": next(iter(pretax)) - next(iter(nonoperating)),
        })
    return facts


def filing_inputs_with_reconciled_operating_income(current, fact_tree, filing, day):
    periods, shares, net, exposure = current["filing_inputs"](fact_tree, filing, day)
    if periods is not None:
        return periods, shares, net, exposure, None
    reconciled = reconciled_operating_facts(fact_tree, filing)
    if not reconciled:
        return periods, shares, net, exposure, None
    amended_tree = dict(fact_tree)
    amended_tree["OperatingIncomeLoss"] = {"units": {"USD": reconciled}}
    periods, shares, net, exposure = current["filing_inputs"](amended_tree, filing, day)
    source = {"method": "pretax-less-net-nonoperating", "tags": [PRETAX, NONOPERATING]}
    return periods, shares, net, exposure, source if periods is not None else None
