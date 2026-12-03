"""Recover filed operating income from complete nonoperating reconciliations."""

from collections import defaultdict

PRETAX = "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"
NONOPERATING = "NonoperatingIncomeExpense"
OTHER_NONOPERATING = "OtherNonoperatingIncomeExpense"
INTEREST_INCOME = "InvestmentIncomeInterest"
INTEREST_EXPENSE = "InterestExpenseNonoperating"
RECIPES = (
    ("pretax-less-net-nonoperating", ((PRETAX, 1), (NONOPERATING, -1))),
    ("pretax-less-other-and-interest", (
        (PRETAX, 1), (OTHER_NONOPERATING, -1), (INTEREST_INCOME, -1), (INTEREST_EXPENSE, 1),
    )),
)


def reconcile_recipe(fact_tree, filing, terms):
    """Return synthetic facts only for uniquely matched, same-filing periods."""
    by_tag = {}
    for tag, _ in terms:
        values = defaultdict(set)
        for fact in fact_tree.get(tag, {}).get("units", {}).get("USD", []):
            if (fact.get("accn") == filing["accession"] and fact.get("start")
                    and fact.get("filed") == filing["filed"]):
                values[(fact["start"], fact["end"])].add(fact["val"])
        by_tag[tag] = values
    reported = defaultdict(set)
    for fact in fact_tree.get("OperatingIncomeLoss", {}).get("units", {}).get("USD", []):
        if (fact.get("accn") == filing["accession"] and fact.get("start")
                and fact.get("filed") == filing["filed"]):
            reported[(fact["start"], fact["end"])].add(fact["val"])
    facts = []
    for span in by_tag[PRETAX]:
        if any(len(by_tag[tag].get(span, set())) != 1 for tag, _ in terms):
            continue
        value = sum(multiplier * next(iter(by_tag[tag][span])) for tag, multiplier in terms)
        if reported.get(span) and reported[span] != {value}:
            continue
        facts.append({
            "start": span[0], "end": span[1], "accn": filing["accession"],
            "filed": filing["filed"], "val": value,
        })
    return facts


def filing_inputs_with_reconciled_operating_income(current, fact_tree, filing, day):
    periods, shares, net, exposure = current["filing_inputs"](fact_tree, filing, day)
    if periods is not None:
        return periods, shares, net, exposure, None
    for method, terms in RECIPES:
        reconciled = reconcile_recipe(fact_tree, filing, terms)
        if not reconciled:
            continue
        amended_tree = dict(fact_tree)
        amended_tree["OperatingIncomeLoss"] = {"units": {"USD": reconciled}}
        periods, shares, net, exposure = current["filing_inputs"](amended_tree, filing, day)
        if periods is not None:
            return periods, shares, net, exposure, {"method": method, "tags": [tag for tag, _ in terms]}
    return periods, shares, net, exposure, None
