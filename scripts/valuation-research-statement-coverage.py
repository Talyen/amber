"""Find comparable operating income in original filed statement calculations."""

import argparse
from collections import defaultdict
from decimal import Decimal
import gzip
import hashlib
import json
from pathlib import Path
import re
import runpy
from xml.etree import ElementTree as XML


HERE = Path(__file__).resolve().parent
POWER = runpy.run_path(str(HERE / "valuation-research-earnings-power.py"))
PRETAX = "us-gaap_IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"
REVENUE = (
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "SalesRevenueNet",
    "Revenues",
    "RevenueFromContractWithCustomerIncludingAssessedTax",
)
OPERATING = {"us-gaap_" + concept for concept in (*REVENUE,
    "OperatingIncomeLoss", "OperatingExpenses", "OperatingCostsAndExpenses",
    "GrossProfit", "CostOfRevenue", "CostOfGoodsSold", "CostOfGoodsAndServicesSold",
    "SellingGeneralAndAdministrativeExpense", "RestructuringCharges",
    "RestructuringAndRelatedCostIncurredCost", "ResearchAndDevelopmentExpense",
    "ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost",
    "ResearchAndDevelopmentAssetAcquiredOtherThanThroughBusinessCombinationWrittenOff",
    "OtherOperatingIncomeExpenseNet",
)}
NONOPERATING = {"us-gaap_" + concept for concept in (
    "InterestExpense", "InterestExpenseNonoperating", "InterestRevenueExpenseNet",
    "InterestIncomeExpenseNonoperatingNet", "InvestmentIncomeInterest",
    "InvestmentIncomeNet", "OtherNonoperatingIncomeExpense", "NonoperatingIncomeExpense",
)}
XLINK = "{http://www.w3.org/1999/xlink}"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def statement_facts(instance, issuer, filing, extension=None):
    for name, expected in (("EntityCentralIndexKey", issuer), ("DocumentType", filing["form"]),
                           ("DocumentPeriodEndDate", filing["periodEnd"])):
        if {node.text.strip() for node in instance.findall("{*}" + name) if node.text} != {expected}:
            raise ValueError(f"{filing['accession']} fails the original filing check for {name}.")
    contexts = {
        node.get("id"): (node.findtext("{*}period/{*}startDate"), node.findtext("{*}period/{*}endDate"))
        for node in instance.findall("{*}context")
        if node.findtext("{*}entity/{*}identifier") == issuer
        and node.find(".//{*}segment") is None and node.find(".//{*}scenario") is None
    }
    units = {node.get("id") for node in instance.findall("{*}unit")
             if len(node) == 1 and (node.findtext("{*}measure") or "").split(":")[-1] == "USD"}
    values = defaultdict(set)
    for element in instance:
        namespace, _, name = element.tag.rpartition("}")
        span = contexts.get(element.get("contextRef"))
        precision = element.get("decimals")
        if (not span or not all(span) or span[1] > filing["periodEnd"]
                or element.get("unitRef") not in units or not element.text or not precision):
            continue
        if re.fullmatch(r"\{https?://fasb\.org/us-gaap/\d{4}(?:-[0-9-]+)?", namespace):
            concept = "us-gaap_" + name
        elif extension and namespace == "{" + extension["namespace"]:
            concept = extension["prefix"] + "_" + name
        else:
            continue
        if precision != "INF" and not re.fullmatch(r"-?\d{1,2}", precision):
            continue
        value = Decimal(element.text)
        if value.is_finite():
            radius = Decimal(0) if precision == "INF" else Decimal("0.5") * 10 ** -Decimal(precision)
            values[(concept, span)].add((value, radius))
    return {key: comparable_amount(items, allow_rounded_duplicates=extension is not None) for key, items in values.items()}


def comparable_amount(items, *, allow_rounded_duplicates):
    if len(items) == 1:
        return next(iter(items))
    if not allow_rounded_duplicates:
        return None
    minimum_radius = min(radius for _, radius in items)
    precise = [value for value, radius in items if radius == minimum_radius]
    if len(precise) != 1:
        return None
    value, = precise
    if all(abs(value - reported) <= radius for reported, radius in items):
        return value, minimum_radius
    return None


def statement_calculations(linkbase):
    for link in linkbase.findall("{*}calculationLink"):
        locators = {node.get(XLINK + "label"): node.get(XLINK + "href").split("#")[-1]
                    for node in link.findall("{*}loc")}
        children = defaultdict(list)
        for arc in link.findall("{*}calculationArc"):
            parent, child = (locators[arc.get(XLINK + field)] for field in ("from", "to"))
            children[parent].append((child, Decimal(arc.get("weight"))))
        role = link.get(XLINK + "role")
        if PRETAX in children and re.search(r"statements?of(?:consolidated)?(?:income|earnings|operations)|incomestatement",
                                            role.rsplit("/", 1)[-1], re.I):
            yield role, children


def operating_amount(facts, children, span, concept=PRETAX, *, extension=None, ancestors=frozenset()):
    if concept in ancestors:
        return None
    direct = facts.get((concept, span))
    if direct is None:
        return None
    value, radius = direct
    if concept in NONOPERATING:
        return value, radius, Decimal(0), {concept}
    if concept in OPERATING or (extension and concept in extension["operatingExpenses"]):
        return value, radius, value, set()
    subtotal = concept in (PRETAX, "us-gaap_CostsAndExpenses") or (extension and concept in extension["subtotals"])
    if not subtotal or not children.get(concept):
        return None
    if len({child for child, _ in children[concept]}) != len(children[concept]):
        return None
    total = operating = error = Decimal(0)
    excluded = set()
    for child, weight in children[concept]:
        if weight not in (-1, 1):
            return None
        component = operating_amount(facts, children, span, child, extension=extension, ancestors=ancestors | {concept})
        if component is None:
            return None
        amount, drift, op, ignored = component
        total += weight * amount
        error += drift
        operating += weight * op
        excluded.update(ignored)
    return (value, radius, operating, excluded) if abs(value - total) <= error + radius else None


def supplemental_periods(instance, linkbase, row, formation, extension=None):
    filing = row["filing"]
    facts = statement_facts(instance, row["issuerId"], filing, extension)
    spans = {span for concept, span in facts if concept == PRETAX}
    candidates = defaultdict(list)
    for role, children in statement_calculations(linkbase):
        operating = []
        removed = {}
        for span in sorted(spans):
            result = operating_amount(facts, children, span, extension=extension)
            if result and result[3]:
                operating.append(dict(accn=filing["accession"], filed=filing["filed"],
                                      start=span[0], end=span[1], val=result[2]))
                removed[span] = result[3]
        data = {"OperatingIncomeLoss": operating}
        for tag in REVENUE:
            data[tag] = [dict(accn=filing["accession"], filed=filing["filed"],
                              start=span[0], end=span[1], val=observation[0])
                         for (concept, span), observation in facts.items()
                         if concept == "us-gaap_" + tag and observation]
        periods = POWER["comparable_facts"]({"facts": data}, filing, formation)
        if periods:
            removed_by_span = {tuple(sorted(removed[(periods[end]["start"], periods[end]["end"])]))
                               for end in ("current", "prior")}
            if len(removed_by_span) == 1:
                for period in (periods["current"], periods["prior"]):
                    for key in ("revenue", "operatingIncome"):
                        value = period[key]
                        period[key] = int(value) if value == value.to_integral_value() else float(value)
                candidates[json.dumps(periods, sort_keys=True)].append((role, sorted(removed_by_span.pop())))
    if len(candidates) == 1:
        periods, roles = next(iter(candidates.items()))
        return {"periods": json.loads(periods), "statementRoles": sorted(roles)}
    return None


def verified_supplement(sources, entry, row, formation):
    issuer, filing = row["issuerId"], row["filing"]
    if entry["accession"] != filing["accession"]:
        return None
    base = (f"https://www.sec.gov/Archives/edgar/data/{int(issuer)}/{filing['accession'].replace('-', '')}/"
            + re.sub(r"\.html?$", "", filing["document"], flags=re.I))
    if entry["instanceUrl"] != base + "_htm.xml" or entry["calculationUrl"] != base + "_cal.xml":
        raise ValueError(f"{filing['accession']} does not match the original SEC source paths.")
    original, calculation = (gzip.decompress((sources / (issuer + suffix)).read_bytes())
                             for suffix in (".xml.gz", ".cal.gz"))
    if digest(original) != entry["instanceSha256"] or digest(calculation) != entry["calculationSha256"]:
        raise ValueError(f"{filing['accession']} supplemental statements differ from the source manifest.")
    result = supplemental_periods(XML.fromstring(original), XML.fromstring(calculation), row, formation,
                                  entry.get("extension"))
    return (result | {"sources": entry}) if result else None


def analyze(snapshot, sources):
    book = json.loads(snapshot.read_bytes())
    roster = [row for row in book["withheld"] if row["reason"] == "comparable-filing-incomplete"]
    results = []
    for row in roster:
        issuer = row["issuerId"]
        instance_path, linkbase_path = (sources / (issuer + ext) for ext in (".xml.gz", ".cal.gz"))
        entry = {"issuerId": issuer, "ticker": row["ticker"], "filing": row["filing"],
                 "originalFundWeightPct": row["fundWeightPct"]}
        if not instance_path.is_file() or not linkbase_path.is_file():
            results.append(entry | {"status": "filing-calculation-unavailable"})
            continue
        instance, linkbase = (gzip.decompress(path.read_bytes()) for path in (instance_path, linkbase_path))
        supplements = supplemental_periods(XML.fromstring(instance), XML.fromstring(linkbase), row, book["formation"])
        results.append(entry | {"instanceSha256": digest(instance), "calculationSha256": digest(linkbase),
                               "status": "comparable-derived-operating-income" if supplements
                               else "operating-income-unresolved"} | (supplements or {}))
    return {"formation": book["formation"], "snapshotSha256": digest(snapshot.read_bytes()), "results": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("sources", type=Path)
    args = parser.parse_args()
    print(json.dumps(analyze(args.snapshot, args.sources), indent=2))
