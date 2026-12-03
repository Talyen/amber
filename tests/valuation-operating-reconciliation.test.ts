import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("reconstructs operating income only from unique values in the accepted filing", () => {
  const source = String.raw`
import json, runpy
m = runpy.run_path("scripts/valuation-reconcile-operating-income.py")
f = {"accession": "current", "filed": "2026-11-01"}
def fact(value, accn="current", start="2026-07-01", end="2026-09-30", filed="2026-11-01"):
    return {"accn": accn, "filed": filed, "start": start, "end": end, "val": value}
def tree(pretax, nonoperating):
    return {m["PRETAX"]: {"units": {"USD": pretax}}, m["NONOPERATING"]: {"units": {"USD": nonoperating}}}
reconcile = lambda tree, filing: m["reconcile_recipe"](tree, filing, m["RECIPES"][0][1])
# Lilly's quarter reports 8.406bn of pretax income and a 0.202bn net nonoperating loss.
base = tree([fact(8406000000)], [fact(-202000000)])
assert reconcile(base, f)[0]["val"] == 8608000000
# A competing value in the same filing is ambiguous. Facts from a later filing are never used.
assert reconcile(tree([fact(8406000000), fact(1)], [fact(-202000000)]), f) == []
assert reconcile(tree([fact(8406000000)], [fact(-202000000, accn="future")]), f) == []
assert reconcile(tree([fact(8406000000)], [fact(-202000000, filed="2026-11-02")]), f) == []
assert reconcile(tree([fact(8406000000)], []), f) == []
# An issuer-supplied operating income must agree with the reconstructed value.
base["OperatingIncomeLoss"] = {"units": {"USD": [fact(8608000000)]}}
assert reconcile(base, f)[0]["val"] == 8608000000
base["OperatingIncomeLoss"] = {"units": {"USD": [fact(1)]}}
assert reconcile(base, f) == []
# Matching quarter and year-to-date periods remain distinct.
q = fact(8406000000)
ytd = fact(26503000000, start="2026-01-01")
nq = fact(-202000000)
nytd = fact(2000000, start="2026-01-01")
assert sorted(r["val"] for r in reconcile(tree([q, ytd], [nq, nytd]), f)) == [8608000000, 26501000000]
# Merck reports all three nonoperating components separately.
components = tree([fact(5559000000)], [])
components[m["OTHER_NONOPERATING"]] = {"units": {"USD": [fact(-27000000)]}}
components[m["INTEREST_INCOME"]] = {"units": {"USD": [fact(52000000)]}}
components[m["INTEREST_EXPENSE"]] = {"units": {"USD": [fact(546000000)]}}
assert m["reconcile_recipe"](components, f, m["RECIPES"][2][1])[0]["val"] == 6080000000
del components[m["INTEREST_INCOME"]]
assert m["reconcile_recipe"](components, f, m["RECIPES"][2][1]) == []
# Merck-style aggregate other expense already contains interest. Its child must not be subtracted twice.
calculation = b'''<linkbase xmlns="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink">
<calculationLink>
<loc xlink:label="p" xlink:href="#us-gaap_IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"/>
<loc xlink:label="r" xlink:href="#us-gaap_Revenues"/>
<loc xlink:label="c" xlink:href="#issuer_CostsAndOther"/>
<loc xlink:label="e" xlink:href="#us-gaap_CostOfRevenue"/>
<loc xlink:label="o" xlink:href="#us-gaap_OtherNonoperatingIncomeExpense"/>
<loc xlink:label="i" xlink:href="#us-gaap_InterestExpenseNonoperating"/>
<calculationArc xlink:from="p" xlink:to="r" weight="1"/>
<calculationArc xlink:from="p" xlink:to="c" weight="-1"/>
<calculationArc xlink:from="c" xlink:to="e" weight="1"/>
<calculationArc xlink:from="c" xlink:to="o" weight="-1"/>
<calculationArc xlink:from="o" xlink:to="i" weight="-1"/>
</calculationLink></linkbase>'''
instance = b'''<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:gaap="http://example/us-gaap" xmlns:us-gaap="http://example/us-gaap" xmlns:issuer="http://example/issuer">
<context id="c"><entity><identifier scheme="x">123</identifier></entity><period><startDate>2026-07-01</startDate><endDate>2026-09-30</endDate></period></context>
<unit id="usd"><measure>iso4217:USD</measure></unit>
<us-gaap:IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest contextRef="c" unitRef="usd" decimals="INF">41</us-gaap:IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest>
<us-gaap:Revenues contextRef="c" unitRef="usd" decimals="INF">100</us-gaap:Revenues>
<issuer:CostsAndOther contextRef="c" unitRef="usd" decimals="INF">59</issuer:CostsAndOther>
<us-gaap:CostOfRevenue contextRef="c" unitRef="usd" decimals="INF">56</us-gaap:CostOfRevenue>
<us-gaap:OtherNonoperatingIncomeExpense contextRef="c" unitRef="usd" decimals="INF">-3</us-gaap:OtherNonoperatingIncomeExpense>
</xbrl>'''
span = {("2026-07-01", "2026-09-30")}
supported = m["supported_recipes"](calculation, instance, "123", span)
assert (m["RECIPES"][1][0], m["RECIPES"][1][1]) in supported
assert (m["RECIPES"][2][0], m["RECIPES"][2][1]) not in supported
assert not m["supported_recipes"](calculation, instance.replace(b">41<", b">42<"), "123", span)
assert not m["supported_recipes"](calculation, instance, "456", span)
assert not m["supported_recipes"](calculation, None, "123", span)
# A separately reported expense is part of the equation only when the filing shows it.
separate = calculation.replace(
    b'<calculationArc xlink:from="o" xlink:to="i" weight="-1"/>',
    b'<calculationArc xlink:from="p" xlink:to="i" weight="-1"/>',
)
instance_with_interest = instance.replace(
    b'</xbrl>', b'<us-gaap:InterestExpenseNonoperating contextRef="c" unitRef="usd" decimals="INF">2</us-gaap:InterestExpenseNonoperating></xbrl>',
).replace(b">41<", b">39<")
support_separate = m["supported_recipes"](separate, instance_with_interest, "123", span)
assert (m["RECIPES"][4][0], m["RECIPES"][4][1]) in support_separate
assert (m["RECIPES"][1][0], m["RECIPES"][1][1]) not in support_separate
# A consolidated revenue subtotal remains valid when dimensional child breakdowns
# are absent from the consolidated instance. The full pretax sum must still match.
with_dimension = calculation.replace(
    b'</calculationLink>',
    b'<loc xlink:label="segment" xlink:href="#issuer_SegmentedRevenue"/>'
    b'<calculationArc xlink:from="r" xlink:to="segment" weight="1"/>'
    b'</calculationLink>',
)
assert (m["RECIPES"][1][0], m["RECIPES"][1][1]) in m["supported_recipes"](
    with_dimension, instance, "123", span)
assert not m["supported_recipes"](with_dimension, instance.replace(b">41<", b">42<"), "123", span)
# A separate interest expense is added back along with the aggregate nonoperating result.
net_nonoperating = separate.replace(b"OtherNonoperatingIncomeExpense", b"NonoperatingIncomeExpense").replace(
    b"InterestExpenseNonoperating", b"InterestExpense")
net_instance = instance_with_interest.replace(b"OtherNonoperatingIncomeExpense", b"NonoperatingIncomeExpense").replace(
    b"InterestExpenseNonoperating", b"InterestExpense")
assert m["RECIPES"][-1] in m["supported_recipes"](net_nonoperating, net_instance, "123", span)
assert m["RECIPES"][0] not in m["supported_recipes"](net_nonoperating, net_instance, "123", span)
# Issuer-specific finance terms can be verified from the original instance.
# Product/service costs are combined only when both members are present, and
# an operating insurance cost must not be mistaken for investment income.
extension_calculation = b'''<linkbase xmlns="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink">
<calculationLink>
<loc xlink:label="p" xlink:href="#us-gaap_IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"/>
<loc xlink:label="r" xlink:href="#us-gaap_Revenues"/>
<loc xlink:label="c" xlink:href="#us-gaap_CostsAndExpenses"/>
<loc xlink:label="e" xlink:href="#us-gaap_CostOfGoodsAndServicesSold"/>
<loc xlink:label="n" xlink:href="#us-gaap_NonoperatingIncomeExpense"/>
<loc xlink:label="i" xlink:href="#issuer_InterestAndOtherFinancialCharges"/>
<loc xlink:label="o" xlink:href="#issuer_InvestmentContractsInsuranceLossesInsuranceAnnuityBenefitsAndOther"/>
<calculationArc xlink:from="p" xlink:to="r" weight="1"/>
<calculationArc xlink:from="p" xlink:to="c" weight="-1"/>
<calculationArc xlink:from="p" xlink:to="n" weight="1"/>
<calculationArc xlink:from="c" xlink:to="e" weight="1"/>
<calculationArc xlink:from="c" xlink:to="i" weight="1"/>
<calculationArc xlink:from="c" xlink:to="o" weight="1"/>
</calculationLink></linkbase>'''
extension_instance = b'''<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:xbrldi="http://xbrl.org/2006/xbrldi" xmlns:us-gaap="http://example/us-gaap" xmlns:issuer="http://example/issuer">
<context id="c"><entity><identifier scheme="x">123</identifier></entity><period><startDate>2026-07-01</startDate><endDate>2026-09-30</endDate></period></context>
<context id="p"><entity><identifier scheme="x">123</identifier><segment><xbrldi:explicitMember dimension="srt:ProductOrServiceAxis">us-gaap:ProductMember</xbrldi:explicitMember></segment></entity><period><startDate>2026-07-01</startDate><endDate>2026-09-30</endDate></period></context>
<context id="s"><entity><identifier scheme="x">123</identifier><segment><xbrldi:explicitMember dimension="srt:ProductOrServiceAxis">us-gaap:ServiceMember</xbrldi:explicitMember></segment></entity><period><startDate>2026-07-01</startDate><endDate>2026-09-30</endDate></period></context>
<unit id="usd"><measure>iso4217:USD</measure></unit>
<us-gaap:IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest contextRef="c" unitRef="usd" decimals="INF">43</us-gaap:IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest>
<us-gaap:Revenues contextRef="c" unitRef="usd" decimals="INF">100</us-gaap:Revenues>
<us-gaap:CostsAndExpenses contextRef="c" unitRef="usd" decimals="INF">60</us-gaap:CostsAndExpenses>
<us-gaap:CostOfGoodsAndServicesSold contextRef="p" unitRef="usd" decimals="INF">30</us-gaap:CostOfGoodsAndServicesSold>
<us-gaap:CostOfGoodsAndServicesSold contextRef="s" unitRef="usd" decimals="INF">20</us-gaap:CostOfGoodsAndServicesSold>
<us-gaap:NonoperatingIncomeExpense contextRef="c" unitRef="usd" decimals="INF">3</us-gaap:NonoperatingIncomeExpense>
<issuer:InterestAndOtherFinancialCharges contextRef="c" unitRef="usd" decimals="INF">5</issuer:InterestAndOtherFinancialCharges>
<issuer:InvestmentContractsInsuranceLossesInsuranceAnnuityBenefitsAndOther contextRef="c" unitRef="usd" decimals="INF">5</issuer:InvestmentContractsInsuranceLossesInsuranceAnnuityBenefitsAndOther>
</xbrl>'''
dynamic = m["extension_recipes"](extension_calculation)
assert len(dynamic) == 1
# Mixed operating and nonoperating expense aggregates cannot be added back.
mixed = extension_calculation.replace(b"InterestAndOtherFinancialCharges",
    b"CostsAndExpensesOperatingAndNonoperating")
assert not m["extension_recipes"](mixed)
assert dict(dynamic[0][1]) == {m["PRETAX"]: 1, "NonoperatingIncomeExpense": -1,
                               "issuer_InterestAndOtherFinancialCharges": 1}
assert m["supported_recipes"](extension_calculation, extension_instance, "123", span, dynamic)
assert not m["supported_recipes"](extension_calculation, extension_instance.replace(
    b'us-gaap:ServiceMember', b'us-gaap:DifferentMember'), "123", span, dynamic)
assert not m["supported_recipes"](extension_calculation, extension_instance.replace(
    b">60<", b">61<"), "123", span, dynamic)
# Standard tags can describe a complete nonoperating recipe without any issuer extension.
statement = separate.replace(b"<calculationLink>",
    b'<calculationLink xlink:role="https://example.com/role/ConsolidatedStatementOfIncome">')
assert not m["extension_recipes"](separate)
standard = m["extension_recipes"](statement)
assert len(standard) == 1
assert dict(standard[0][1]) == {
    m["PRETAX"]: 1, "OtherNonoperatingIncomeExpense": -1,
    "InterestExpenseNonoperating": 1,
}
assert m["supported_recipes"](separate, instance_with_interest, "123", span, standard)
assert not m["supported_recipes"](separate, instance_with_interest.replace(
    b">39<", b">40<"), "123", span, standard)

# Segment reconciliation and tax schedules may use different definitions.
# Prefer the consolidated income statement when its role is present.
segment = separate.replace(b"<calculationLink>",
    b'<calculationLink xlink:role="https://example.com/role/SegmentReconciliation">').replace(
    b"InterestExpenseNonoperating", b"issuer_FinancingCharges")
segment_link = b"<calculationLink" + segment.split(b"<calculationLink", 1)[1].split(b"</linkbase>", 1)[0]
both = statement.replace(b"</linkbase>", segment_link + b"</linkbase>")
assert m["extension_recipes"](both) == standard
assert m["supported_recipes"](both, instance_with_interest, "123", span, standard)
# Similar-looking operating expenses and earnings subtotals are not finance costs.
for tag in ("OtherNoninterestExpense", "InterestExpenseOperating", "EarningsBeforeInterestAndTaxes",
            "IncomeLossBeforeInvestmentIncomeAndIncomeTaxes"):
    assert not m["nonoperating_term"](tag), tag
    amended = statement.replace(b"InterestExpenseNonoperating", tag.encode())
    terms = m["extension_recipes"](amended)
    assert all(tag not in dict(recipe) for _, recipe in terms), tag
for tag in ("InterestIncomeAndOther", "OtherExpenseAndIncome", "OtherExpenseIncomeNet",
            "OtherNoninterestExpense", "OtherDeductionsNet"):
    ambiguous = statement.replace(b"us-gaap_InterestExpenseNonoperating", ("issuer_" + tag).encode())
    assert not m["extension_recipes"](ambiguous), tag

print(json.dumps({"ok": True}))
`;
  const result = execFileSync("python3", ["-c", source], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(result), { ok: true });
});
