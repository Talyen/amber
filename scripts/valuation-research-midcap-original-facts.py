import gzip
import hashlib
import json
import re
import sys
from collections import defaultdict
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path
from xml.etree import ElementTree

archive = Path(sys.argv[1])
source_bytes = (archive / "original-statements.json").read_bytes()
plan_bytes = (archive / "original-filing-plan.json").read_bytes()
plan = json.loads(plan_bytes)
delivery = json.loads(source_bytes)
def sha(raw):
    return hashlib.sha256(raw).hexdigest()
assert delivery["planSha256"] == sha(plan_bytes)
by_accession = {row["accession"]: row for row in delivery["sources"]}
assert len(by_accession) == len(plan["records"])
cutoff = date.fromisoformat(plan["decision"]["date"])
tags = set(plan["tags"])
facts = defaultdict(dict)
source_values = defaultdict(set)
exact_dates = {}
rejections = {}
accepted = {}
def fiscal_month(value):
    day = date.fromisoformat(value)
    if day.day > 15:
        return day.year, day.month
    return (day.year, day.month - 1) if day.month > 1 else (day.year - 1, 12)
def direct_values(root, field):
    return {node.text.strip() for node in root.findall("{*}" + field) if node.text}
def contexts(root, entity):
    for context in root.findall("{*}context"):
        if (context.find("{*}entity/{*}segment") is not None or context.find("{*}scenario") is not None
                or (context.findtext("{*}entity/{*}identifier") or "").zfill(10) != entity):
            continue
        period = context.find("{*}period")
        if period is None:
            continue
        start = period.findtext("{*}startDate")
        end = period.findtext("{*}endDate") or period.findtext("{*}instant")
        if end and date.fromisoformat(end) <= cutoff:
            yield context.get("id"), (start, end)
def fact_units(root):
    for unit in root.findall("{*}unit"):
        direct = list(unit)
        if len(direct) == 1 and direct[0].tag.endswith("}measure"):
            label = (direct[0].text or "").split(":")[-1]
            if label in {"USD", "shares"}:
                yield unit.get("id"), label

for record in plan["records"]:
    accession, issuer = record["accession"], record["cik"]
    source = by_accession[accession]
    if source["status"] != "retained":
        rejections[accession] = source["status"]
        continue
    packed = archive / "original-statements" / (accession + ".xml.gz")
    raw = gzip.decompress(packed.read_bytes())
    assert sha(raw) == source["sha256"], accession
    root = ElementTree.fromstring(raw)
    identity = direct_values(root, "EntityCentralIndexKey")
    filing_dates = direct_values(root, "DocumentPeriodEndDate")
    if {item.zfill(10) for item in identity} != {issuer} or len(filing_dates) != 1:
        rejections[accession] = "ambiguous-original-entity-or-period"
        continue
    exact = next(iter(filing_dates))
    if fiscal_month(exact) != fiscal_month(record["periodEnd"]) or date.fromisoformat(exact) > cutoff:
        rejections[accession] = "original-period-outside-registered-month"
        continue
    exact_dates[accession] = exact
    accepted[accession] = source["sha256"]
    context_by_id = dict(contexts(root, issuer))
    units = dict(fact_units(root))
    for element in root:
        namespace, _, tag = element.tag.rpartition("}")
        if tag not in tags:
            continue
        if re.match(r"^\{https?://fasb\.org/us-gaap/\d{4}(?:-[0-9-]+)?$", namespace):
            taxonomy = "us-gaap"
        elif re.match(r"^\{https?://xbrl\.sec\.gov/dei/\d{4}(?:-[0-9-]+)?$", namespace):
            taxonomy = "dei"
        else:
            continue
        unit = units.get(element.get("unitRef"))
        context = context_by_id.get(element.get("contextRef"))
        if not unit or not context or element.text is None:
            continue
        try:
            value = Decimal(element.text.strip())
        except InvalidOperation:
            continue
        if not value.is_finite():
            continue
        start, end = context
        decimals = element.get("decimals")
        tolerance = None
        if decimals == "INF":
            tolerance = Decimal(0)
        elif decimals and re.fullmatch(r"-?\d{1,2}", decimals):
            tolerance = Decimal(5) * Decimal(10) ** (-int(decimals) - 1)
        source_values[issuer, taxonomy, tag, unit, accession, start, end].add((value, tolerance))

rounding_reconciled = 0
conflicting_values = 0
for (issuer, taxonomy, tag, unit, accession, start, end), observations in source_values.items():
    values = {value for value, _ in observations}
    if len(values) > 1:
        stated = [(tolerance, value) for value, tolerance in observations if tolerance is not None]
        if stated:
            best_tolerance = min(tolerance for tolerance, _ in stated)
            best = {value for tolerance, value in stated if tolerance == best_tolerance}
            if len(best) == 1:
                precise = next(iter(best))
                if all(value == precise or tolerance is not None and abs(value - precise) <= tolerance
                       for value, tolerance in observations):
                    values = {precise}
                    rounding_reconciled += 1
        if len(values) > 1:
            conflicting_values += 1
    series = facts[issuer].setdefault(taxonomy, {}).setdefault(tag, {"units": {}})["units"].setdefault(unit, [])
    for value in sorted(values):
        item = {"accn": accession, "end": end, "val": int(value) if value == value.to_integral_value() else float(value)}
        if start:
            item["start"] = start
        series.append(item)

out = archive / "original-facts"
out.mkdir(exist_ok=True)
outputs = {}
for issuer, facts_by_taxonomy in sorted(facts.items()):
    payload = json.dumps({"cik": int(issuer), "facts": facts_by_taxonomy}, sort_keys=True, separators=(",", ":")).encode()
    packed = gzip.compress(payload, mtime=0)
    name = "CIK" + issuer + ".json.gz"
    (out / name).write_bytes(packed)
    outputs[name] = sha(packed)
print(json.dumps({"planSha256": sha(plan_bytes), "originalSourcesSha256": sha(source_bytes),
                  "exactPeriods": exact_dates, "acceptedInstances": accepted, "unresolvedInstances": rejections,
                  "roundingReconciledContexts": rounding_reconciled, "conflictingContexts": conflicting_values,
                  "issuerFactsSha256": outputs}, indent=2))
