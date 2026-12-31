"""Recover operating income only when the filed calculation tree supports it."""

from collections import defaultdict
from io import BytesIO
from pathlib import Path
import re
import runpy
from xml.etree import ElementTree

CONSOLIDATED_REVENUE = runpy.run_path(str(Path(__file__).with_name("valuation-consolidated-revenue.py")))

PRETAX = "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"
NONOPERATING = "NonoperatingIncomeExpense"
OTHER_NONOPERATING = "OtherNonoperatingIncomeExpense"
INTEREST_INCOME = "InvestmentIncomeInterest"
INVESTMENT_INCOME_NET = "InvestmentIncomeNet"
INTEREST_EXPENSE = "InterestExpenseNonoperating"
INTEREST_INCOME_OTHER = "InterestIncomeOther"
EXPENSE = "InterestExpense"
NET_INTEREST = "InterestIncomeExpenseNonoperatingNet"
NET_INTEREST_REVENUE = "InterestRevenueExpenseNet"
RECIPES = (
    ("pretax-less-net-nonoperating", ((PRETAX, 1), (NONOPERATING, -1))),
    ("pretax-less-other-nonoperating", ((PRETAX, 1), (OTHER_NONOPERATING, -1))),
    ("pretax-less-other-and-interest", (
        (PRETAX, 1), (OTHER_NONOPERATING, -1), (INTEREST_INCOME, -1), (INTEREST_EXPENSE, 1),
    )),
    ("pretax-less-other-and-interest", (
        (PRETAX, 1), (OTHER_NONOPERATING, -1), (INTEREST_INCOME_OTHER, -1), (EXPENSE, 1),
    )),
    ("pretax-less-other-and-interest-expense", (
        (PRETAX, 1), (OTHER_NONOPERATING, -1), (INTEREST_EXPENSE, 1),
    )),
    ("pretax-less-other-and-net-interest", (
        (PRETAX, 1), (OTHER_NONOPERATING, -1), (NET_INTEREST, -1),
    )),
    ("pretax-less-net-interest", ((PRETAX, 1), (NET_INTEREST_REVENUE, -1))),
    ("pretax-less-other-and-interest", (
        (PRETAX, 1), (OTHER_NONOPERATING, -1), (INTEREST_INCOME, -1), (EXPENSE, 1),
    )),
    ("pretax-less-investment-income-net", ((PRETAX, 1), (INVESTMENT_INCOME_NET, -1))),
    ("pretax-less-net-nonoperating-plus-interest", (
        (PRETAX, 1), (NONOPERATING, -1), (EXPENSE, 1),
    )),
)
# Revenue tags used by the comparable-period extractor are operating inputs.
# Their breakdown can contain dimensional components absent from the consolidated
# instance, so verify the reported aggregate without demanding those children.
REVENUE = {
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "RevenueFromContractWithCustomerIncludingAssessedTax",
    "SalesRevenueNet",
    "Revenues",
    "RegulatedAndUnregulatedOperatingRevenue",
    "OperatingRevenue",
}
XLINK = "{http://www.w3.org/1999/xlink}"
NONOPERATING_NAME = re.compile(r"nonoperat|interest|investment(?:income|gain|loss|securit|in|from)|equitymethod|equityin|pension|postretirement|financ|debt|foreignexchange|foreigncurrency|fairvalue|unrealized|securities", re.IGNORECASE)
OPERATING_TERM_NAME = re.compile(r"noninterest|before(?:interest|investment)|interestexpenseoperating", re.IGNORECASE)
AMBIGUOUS_TERM_NAME = re.compile(
    r"^(?:(?:interest(?:income|expense)?|investmentincome)andother(?!financial|financing|borrowing|debt)"
    r"|other(?:expense(?:and)?income|income(?:and)?expense|deductionsnet|noninterestexpense))", re.IGNORECASE,
)
STATEMENT_NAME = re.compile(r"statement.*(?:income|earning|operation)|(?:income|earning|operation).*statement", re.IGNORECASE)
NOTE_NAME = re.compile(r"detail|schedule|segment|taxescomponent|incometax|reconciliation", re.IGNORECASE)
# Issuer lines whose names are ambiguous but whose filed breakdown is entirely nonoperating.
# IBM itemizes currency, derivatives, interest income, securities, retirement costs and other
# items under "Other (income) and expense" in every periodic filing:
# https://www.sec.gov/Archives/edgar/data/51143/000005114326000095/ibm-20260930.htm
REVIEWED_NONOPERATING = {51143: {"ibm_OtherExpenseAndIncome"}}
MIXED_OPERATING_NAME = re.compile(r"operatingandnonoperating|nonoperatingandoperating", re.IGNORECASE)


def reported_instance_facts(instance, issuer):
    """Read unsegmented, USD duration facts from the original issuer instance."""
    try:
        parser = ElementTree.iterparse(BytesIO(instance), events=("start-ns",))
        namespaces = dict(binding for _, binding in parser)
        document = parser.root
    except ElementTree.ParseError:
        return {}
    contexts = {}
    segments = {}
    for context in document.findall("{*}context"):
        identifier = context.findtext("{*}entity/{*}identifier")
        start = context.findtext("{*}period/{*}startDate")
        end = context.findtext("{*}period/{*}endDate")
        if (identifier and identifier.isdigit() and int(identifier) == int(issuer) and start and end
                and context.find("{*}entity/{*}segment") is None and context.find("{*}scenario") is None):
            contexts[context.get("id")] = (start, end)
        elif (identifier and identifier.isdigit() and int(identifier) == int(issuer) and start and end
              and context.find("{*}scenario") is None):
            segment = context.find("{*}entity/{*}segment")
            members = list(segment) if segment is not None else []
            if (len(members) == 1 and members[0].tag.endswith("}explicitMember")
                    and members[0].get("dimension", "").split(":")[-1] == "ProductOrServiceAxis"
                    and (members[0].text or "").split(":")[-1] in ("ProductMember", "ServiceMember")):
                segments[context.get("id")] = (start, end, members[0].text.split(":")[-1])
    usd_units = {unit.get("id") for unit in document.findall("{*}unit")
                 if (unit.findtext("{*}measure") or "").split(":")[-1] == "USD"}
    prefixes = {uri: prefix for prefix, uri in namespaces.items()}
    result = defaultdict(set)
    breakdown = defaultdict(set)
    for item in document:
        context = item.get("contextRef")
        span = contexts.get(context)
        segment = segments.get(context)
        if not (span or segment) or item.get("unitRef") not in usd_units or not item.text or not item.tag.startswith("{"):
            continue
        uri, local = item.tag[1:].split("}", 1)
        prefix = prefixes.get(uri)
        if not prefix:
            continue
        try:
            value = float(item.text)
            decimals = item.get("decimals")
            rounding = 0 if decimals == "INF" else 0.5 * 10 ** (-int(decimals or "0"))
        except (ValueError, OverflowError):
            continue
        if span:
            result[(prefix + "_" + local, span)].add((value, rounding))
        else:
            breakdown[(prefix + "_" + local, segment[:2], segment[2])].add((value, rounding))
    # This standard cost subtotal may be split into product and service rows.
    # The calculation tree must still reconcile the inferred sum with its parent.
    for label, span, member in breakdown:
        if (label not in {"us-gaap_CostOfGoodsAndServicesSold", "us-gaap_CostOfRevenue"}
                or member != "ProductMember" or (label, span) in result):
            continue
        product = unique_reported_value(breakdown.get((label, span, "ProductMember"), set()))
        service = unique_reported_value(breakdown.get((label, span, "ServiceMember"), set()))
        if product and service:
            result[(label, span)].add((product[0] + service[0], product[1] + service[1]))
    return result


def unique_reported_value(values):
    if not values:
        return None
    value, rounding = min(values, key=lambda item: item[1])
    if any(abs(value - other) > rounding + uncertainty for other, uncertainty in values):
        return None
    return value, rounding


def nonoperating_term(name):
    return bool(NONOPERATING_NAME.search(name) and not OPERATING_TERM_NAME.search(name))


def primary_income_statement(link):
    role = link.get(XLINK + "role", "")
    return bool(STATEMENT_NAME.search(role) and not NOTE_NAME.search(role))


def income_statement_links(document):
    links = document.findall("{*}calculationLink")
    statements = [link for link in links if primary_income_statement(link)]
    return statements or links


def verify_competing_revenue(periods, calculation, instance, issuer, reconstructed):
    """Resolve competing revenue tags from the primary statement for both periods."""
    if not calculation or not instance:
        return None
    try:
        document = ElementTree.fromstring(calculation)
    except ElementTree.ParseError:
        return None
    links = [link for link in document.findall("{*}calculationLink") if primary_income_statement(link)]
    root = PRETAX if reconstructed else "OperatingIncomeLoss"
    reported = reported_instance_facts(instance, issuer)
    if not reconstructed:
        for term in ("current", "prior"):
            period = periods[term]
            span = period["start"], period["end"]
            income = unique_reported_value(reported.get(("us-gaap_OperatingIncomeLoss", span)))
            if income is None or abs(income[0] - period["operatingIncome"]) > income[1]:
                return None
    return CONSOLIDATED_REVENUE["consolidated_statement_revenue"](
        periods, links, reported, REVENUE, root)


def supported_recipes(calculation, instance=None, issuer=None, spans=(), recipes=RECIPES):
    """Identify complete nonoperating terms in a sum verified against original reported facts."""
    if not calculation or not instance or not issuer:
        return {}
    try:
        document = ElementTree.fromstring(calculation)
    except ElementTree.ParseError:
        return {}
    return supported_statement_recipes(document, reported_instance_facts(instance, issuer), spans, recipes)


def supported_statement_recipes(document, facts, spans, recipes, reviewed=frozenset()):
    verified = defaultdict(set)

    for link in income_statement_links(document):
        names = {loc.get(XLINK + "label"): loc.get(XLINK + "href", "").split("#")[-1]
                 for loc in link.findall("{*}loc")}
        children = defaultdict(list)
        for arc in link.findall("{*}calculationArc"):
            parent = names.get(arc.get(XLINK + "from"), "")
            child = names.get(arc.get(XLINK + "to"), "")
            try:
                weight = float(arc.get("weight", ""))
            except ValueError:
                continue
            if (child, weight) not in children[parent]:
                children[parent].append((child, weight))
        root = "us-gaap_" + PRETAX
        if root not in children:
            continue
        terms = defaultdict(float)
        invalid = [False]

        def visit(label, multiplier, ancestors):
            if label in ancestors:
                invalid[0] = True
                return
            local = label.split("_", 1)[-1]
            if label in reviewed:
                terms[label] += multiplier
                return
            if label != root and (MIXED_OPERATING_NAME.search(local) or AMBIGUOUS_TERM_NAME.search(local)):
                invalid[0] = True
                return
            if label != root and nonoperating_term(local):
                terms[label] += multiplier
                return
            if label.startswith("us-gaap_") and local in REVENUE:
                return
            for child, weight in children.get(label, []):
                visit(child, multiplier * weight, ancestors | {label})

        visit(root, 1, set())
        if invalid[0]:
            continue

        def sums_correctly(label, span, ancestors):
            if label in ancestors:
                return False
            selected = unique_reported_value(facts.get((label, span), set()))
            if selected is None:
                return False
            value, rounding = selected
            local = label.split("_", 1)[-1]
            if label != root and (nonoperating_term(local) or
                                  (label.startswith("us-gaap_") and local in REVENUE)):
                return True
            edges = children.get(label, [])
            if not edges:
                return True
            components = []
            for child, weight in edges:
                selected = unique_reported_value(facts.get((child, span), set()))
                if selected is None or not sums_correctly(child, span, ancestors | {label}):
                    return False
                number, uncertainty = selected
                components.append((weight * number, abs(weight) * uncertainty))
            return abs(value - sum(v for v, _ in components)) <= rounding + sum(u for _, u in components) + 0.01

        for method, recipe in recipes:
            expected = {(tag if "_" in tag else "us-gaap_" + tag): -weight
                        for tag, weight in recipe if tag != PRETAX}
            if dict(terms) == expected:
                for span in spans:
                    if sums_correctly(root, span, set()):
                        verified[(method, recipe)].add(span)
    return verified


def extension_recipes(calculation):
    """Find nonoperating filing terms, including issuer-specific tags."""
    try:
        document = ElementTree.fromstring(calculation)
    except (ElementTree.ParseError, TypeError):
        return ()
    return extension_recipes_from_statement(document)


def extension_recipes_from_statement(document, reviewed=frozenset()):
    recipes = set()
    root = "us-gaap_" + PRETAX
    for link in income_statement_links(document):
        names = {loc.get(XLINK + "label"): loc.get(XLINK + "href", "").split("#")[-1]
                 for loc in link.findall("{*}loc")}
        children = defaultdict(list)
        for arc in link.findall("{*}calculationArc"):
            parent = names.get(arc.get(XLINK + "from"), "")
            child = names.get(arc.get(XLINK + "to"), "")
            try:
                edge = (child, float(arc.get("weight", "")))
            except ValueError:
                continue
            if edge not in children[parent]:
                children[parent].append(edge)
        if root not in children:
            continue
        terms = defaultdict(float)
        invalid = [False]

        def visit(label, multiplier, ancestors):
            if label in ancestors:
                invalid[0] = True
                return
            local = label.split("_", 1)[-1]
            if label in reviewed:
                terms[label] += multiplier
                return
            if label != root and (MIXED_OPERATING_NAME.search(local) or AMBIGUOUS_TERM_NAME.search(local)):
                invalid[0] = True
                return
            if label != root and nonoperating_term(local):
                terms[label] += multiplier
                return
            if label.startswith("us-gaap_") and local in REVENUE:
                return
            for child, weight in children.get(label, []):
                visit(child, multiplier * weight, ancestors | {label})

        visit(root, 1, set())
        if invalid[0] or not terms:
            continue
        # Historically, extension-based recipes were accepted without a role.
        # New standard-tag recipes require the primary income statement.
        if not primary_income_statement(link) and all(label.startswith("us-gaap_") for label in terms):
            continue
        recipe = ((PRETAX, 1),) + tuple(
            (label.removeprefix("us-gaap_"), -weight) for label, weight in sorted(terms.items()))
        recipes.add(("pretax-less-filed-nonoperating-terms", recipe))
    return tuple(sorted(recipes))


def reconcile_recipe(fact_tree, filing, terms):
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


def instance_us_gaap_fact_tree(instance, issuer, filing):
    """Build a us-gaap fact tree from a verified filing instance when Company Facts omits the accession."""
    try:
        parser = ElementTree.iterparse(BytesIO(instance), events=("start-ns",))
        namespaces = dict(binding for _, binding in parser)
        document = parser.root
    except (ElementTree.ParseError, TypeError):
        return {}
    contexts = {}
    for context in document.findall("{*}context"):
        identifier = context.findtext("{*}entity/{*}identifier")
        if (not identifier or not identifier.isdigit() or int(identifier) != int(issuer)
                or context.find("{*}entity/{*}segment") is not None
                or context.find("{*}scenario") is not None):
            continue
        start = context.findtext("{*}period/{*}startDate")
        end = context.findtext("{*}period/{*}endDate")
        instant = context.findtext("{*}period/{*}instant")
        if start and end:
            contexts[context.get("id")] = ("duration", start, end)
        elif instant:
            contexts[context.get("id")] = ("instant", None, instant)
    units = {}
    for unit in document.findall("{*}unit"):
        measure = (unit.findtext("{*}measure") or "").split(":")[-1]
        if measure in ("USD", "shares"):
            units[unit.get("id")] = measure
    prefixes = {uri: prefix for prefix, uri in namespaces.items()}
    grouped = defaultdict(set)
    for item in document:
        ctx = contexts.get(item.get("contextRef"))
        unit = units.get(item.get("unitRef"))
        if not ctx or not unit or not item.text or not item.tag.startswith("{"):
            continue
        uri, local = item.tag[1:].split("}", 1)
        if prefixes.get(uri) != "us-gaap":
            continue
        try:
            value = float(item.text)
            decimals = item.get("decimals")
            rounding = 0 if decimals in (None, "INF") else 0.5 * 10 ** (-int(decimals))
        except (ValueError, OverflowError):
            continue
        grouped[(local, unit, ctx[1], ctx[2])].add((value, rounding))
    tree = {}
    for (local, unit, start, end), values in grouped.items():
        selected = unique_reported_value(values)
        if selected is None:
            continue
        row = {"end": end, "val": selected[0], "accn": filing["accession"],
               "filed": filing["filed"], "form": filing.get("form", "")}
        if start is not None:
            row["start"] = start
        tree.setdefault(local, {"units": {}})["units"].setdefault(unit, []).append(row)
    return tree


def has_accession_facts(fact_tree, accession):
    """Return True if Company Facts already includes any USD fact for this accession."""
    return any(
        fact.get("accn") == accession
        for tag_data in fact_tree.values()
        for fact in tag_data.get("units", {}).get("USD", ())
    )


def merge_missing_accession_facts(fact_tree, instance, issuer, filing):
    """Supplement Company Facts with the verified filing instance only when the accession is absent."""
    if not instance or not issuer or has_accession_facts(fact_tree, filing["accession"]):
        return fact_tree, False
    supplemental = instance_us_gaap_fact_tree(instance, issuer, filing)
    if not supplemental:
        return fact_tree, False
    merged = dict(fact_tree)
    for tag, tag_data in supplemental.items():
        existing = merged.get(tag)
        if not existing:
            merged[tag] = tag_data
            continue
        units = dict(existing.get("units", {}))
        for unit, rows in tag_data["units"].items():
            units[unit] = list(units.get(unit, ())) + rows
        merged[tag] = {**existing, "units": units}
    return merged, True


def filing_inputs_with_reconciled_operating_income(current, fact_tree, filing, day, calculation=None, instance=None, issuer=None):
    merged_tree, from_instance = merge_missing_accession_facts(fact_tree, instance, issuer, filing)
    periods, shares, net, exposure = current["filing_inputs"](merged_tree, filing, day)
    if periods is not None:
        source = {"method": "filing-instance-us-gaap", "tags": [periods["revenueTag"], "OperatingIncomeLoss"]} if from_instance else None
        return periods, shares, net, exposure, source
    if not calculation or not instance or not issuer:
        return periods, shares, net, exposure, None
    fact_tree = merged_tree
    try:
        document = ElementTree.fromstring(calculation)
    except ElementTree.ParseError:
        return periods, shares, net, exposure, None
    reported = reported_instance_facts(instance, issuer)
    reviewed = REVIEWED_NONOPERATING.get(int(issuer), frozenset())
    candidates = {(method, terms): reconcile_recipe(fact_tree, filing, terms) for method, terms in RECIPES}
    spans = {(fact["start"], fact["end"]) for facts in candidates.values() for fact in facts}
    supported = supported_statement_recipes(document, reported, spans, RECIPES, reviewed)
    for method, terms in RECIPES:
        verified_spans = supported.get((method, terms), set())
        reconciled = []
        for fact in candidates[(method, terms)]:
            span = (fact["start"], fact["end"])
            if span not in verified_spans:
                continue
            components = [(unique_reported_value(reported.get(("us-gaap_" + tag, span), set())), weight)
                          for tag, weight in terms]
            if any(value is None for value, _ in components):
                continue
            expected = sum(value[0] * weight for value, weight in components)
            uncertainty = sum(value[1] * abs(weight) for value, weight in components)
            if abs(fact["val"] - expected) <= uncertainty:
                reconciled.append(fact)
        if not reconciled:
            continue
        amended_tree = dict(fact_tree)
        amended_tree["OperatingIncomeLoss"] = {"units": {"USD": reconciled}}
        periods, shares, net, exposure = current["filing_inputs"](amended_tree, filing, day)
        if periods is not None:
            return periods, shares, net, exposure, {"method": method, "tags": [tag for tag, _ in terms]}
    # Discover the filed nonoperating terms from the original statement tree.
    # Issuer extensions come from its unsegmented instance. Both standard tags
    # and extensions must reconcile to the original statement for each period.
    dynamic = extension_recipes_from_statement(document, reviewed)
    if dynamic:
        expanded = dict(fact_tree)
        for _, terms in dynamic:
            for tag, _ in terms:
                if "_" not in tag or tag in expanded:
                    continue
                rows = []
                for (label, span), values in reported.items():
                    if label != tag:
                        continue
                    value = unique_reported_value(values)
                    if value is not None:
                        rows.append({"start": span[0], "end": span[1], "accn": filing["accession"],
                                     "filed": filing["filed"], "val": value[0]})
                expanded[tag] = {"units": {"USD": rows}}
        candidates = {(method, terms): reconcile_recipe(expanded, filing, terms) for method, terms in dynamic}
        spans = {(fact["start"], fact["end"]) for facts in candidates.values() for fact in facts}
        supported = supported_statement_recipes(document, reported, spans, dynamic, reviewed)
        accepted = defaultdict(set)
        tags = set()
        for (method, terms), rows in candidates.items():
            for fact in rows:
                span = (fact["start"], fact["end"])
                if span not in supported.get((method, terms), set()):
                    continue
                components = [(unique_reported_value(reported.get(
                    (tag if "_" in tag else "us-gaap_" + tag, span), set())), weight)
                              for tag, weight in terms]
                if any(value is None for value, _ in components):
                    continue
                value = sum(item[0] * weight for item, weight in components)
                uncertainty = sum(item[1] * abs(weight) for item, weight in components)
                if abs(fact["val"] - value) <= uncertainty:
                    accepted[span].add(fact["val"])
                    tags.update(tag for tag, _ in terms)
        facts = [{"start": span[0], "end": span[1], "accn": filing["accession"], "filed": filing["filed"],
                  "val": next(iter(values))} for span, values in accepted.items() if len(values) == 1]
        amended_tree = dict(fact_tree)
        amended_tree["OperatingIncomeLoss"] = {"units": {"USD": facts}}
        periods, shares, net, exposure = current["filing_inputs"](amended_tree, filing, day)
        if periods is not None:
            links = income_statement_links(document)
            periods = CONSOLIDATED_REVENUE["consolidated_statement_revenue"](
                periods, links, reported, REVENUE, PRETAX)
        if periods is not None:
            return periods, shares, net, exposure, {
                "method": "pretax-less-filed-nonoperating-terms", "tags": sorted(tags)}
    return periods, shares, net, exposure, None
