from pathlib import Path
import runpy
import unittest

M = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-reconcile-operating-income.py"))


class OperatingReconciliationTests(unittest.TestCase):
    def test_reconstructs_operating_income_only_from_unique_values_in_accepted_filing(self):
        f = {"accession": "current", "filed": "2026-11-01"}

        def fact(value, accn="current", start="2026-07-01", end="2026-09-30", filed="2026-11-01"):
            return {"accn": accn, "filed": filed, "start": start, "end": end, "val": value}

        def tree(pretax, nonoperating):
            return {M["PRETAX"]: {"units": {"USD": pretax}}, M["NONOPERATING"]: {"units": {"USD": nonoperating}}}

        reconcile = lambda t, filing: M["reconcile_recipe"](t, filing, M["RECIPES"][0][1])

        base = tree([fact(8406000000)], [fact(-202000000)])
        self.assertEqual(reconcile(base, f)[0]["val"], 8608000000)
        self.assertEqual(reconcile(tree([fact(8406000000), fact(1)], [fact(-202000000)]), f), [])
        self.assertEqual(reconcile(tree([fact(8406000000)], [fact(-202000000, accn="future")]), f), [])
        self.assertEqual(reconcile(tree([fact(8406000000)], [fact(-202000000, filed="2026-11-02")]), f), [])
        self.assertEqual(reconcile(tree([fact(8406000000)], []), f), [])

        base["OperatingIncomeLoss"] = {"units": {"USD": [fact(8608000000)]}}
        self.assertEqual(reconcile(base, f)[0]["val"], 8608000000)
        base["OperatingIncomeLoss"] = {"units": {"USD": [fact(1)]}}
        self.assertEqual(reconcile(base, f), [])

        q = fact(8406000000)
        ytd = fact(26503000000, start="2026-01-01")
        nq = fact(-202000000)
        nytd = fact(2000000, start="2026-01-01")
        self.assertEqual(sorted(r["val"] for r in reconcile(tree([q, ytd], [nq, nytd]), f)), [8608000000, 26501000000])

        components = tree([fact(5559000000)], [])
        components[M["OTHER_NONOPERATING"]] = {"units": {"USD": [fact(-27000000)]}}
        components[M["INTEREST_INCOME"]] = {"units": {"USD": [fact(52000000)]}}
        components[M["INTEREST_EXPENSE"]] = {"units": {"USD": [fact(546000000)]}}
        self.assertEqual(M["reconcile_recipe"](components, f, M["RECIPES"][2][1])[0]["val"], 6080000000)
        del components[M["INTEREST_INCOME"]]
        self.assertEqual(M["reconcile_recipe"](components, f, M["RECIPES"][2][1]), [])

        calculation = b"""<linkbase xmlns="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink">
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
</calculationLink></linkbase>"""
        instance = b"""<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:gaap="http://example/us-gaap" xmlns:us-gaap="http://example/us-gaap" xmlns:issuer="http://example/issuer">
<context id="c"><entity><identifier scheme="x">123</identifier></entity><period><startDate>2026-07-01</startDate><endDate>2026-09-30</endDate></period></context>
<unit id="usd"><measure>iso4217:USD</measure></unit>
<us-gaap:IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest contextRef="c" unitRef="usd" decimals="INF">41</us-gaap:IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest>
<us-gaap:Revenues contextRef="c" unitRef="usd" decimals="INF">100</us-gaap:Revenues>
<issuer:CostsAndOther contextRef="c" unitRef="usd" decimals="INF">59</issuer:CostsAndOther>
<us-gaap:CostOfRevenue contextRef="c" unitRef="usd" decimals="INF">56</us-gaap:CostOfRevenue>
<us-gaap:OtherNonoperatingIncomeExpense contextRef="c" unitRef="usd" decimals="INF">-3</us-gaap:OtherNonoperatingIncomeExpense>
</xbrl>"""
        span = {("2026-07-01", "2026-09-30")}
        supported = M["supported_recipes"](calculation, instance, "123", span)
        self.assertIn((M["RECIPES"][1][0], M["RECIPES"][1][1]), supported)
        self.assertNotIn((M["RECIPES"][2][0], M["RECIPES"][2][1]), supported)
        self.assertFalse(M["supported_recipes"](calculation, instance.replace(b">41<", b">42<"), "123", span))
        self.assertFalse(M["supported_recipes"](calculation, instance, "456", span))
        self.assertFalse(M["supported_recipes"](calculation, None, "123", span))

        separate = calculation.replace(
            b'<calculationArc xlink:from="o" xlink:to="i" weight="-1"/>',
            b'<calculationArc xlink:from="p" xlink:to="i" weight="-1"/>',
        )
        instance_with_interest = instance.replace(
            b"</xbrl>",
            b'<us-gaap:InterestExpenseNonoperating contextRef="c" unitRef="usd" decimals="INF">2</us-gaap:InterestExpenseNonoperating></xbrl>',
        ).replace(b">41<", b">39<")
        support_separate = M["supported_recipes"](separate, instance_with_interest, "123", span)
        separate_recipe = next(r for r in M["RECIPES"] if r[0] == "pretax-less-other-and-interest-expense")
        self.assertIn(separate_recipe, support_separate)
        self.assertNotIn((M["RECIPES"][1][0], M["RECIPES"][1][1]), support_separate)

        with_dimension = calculation.replace(
            b"</calculationLink>",
            b'<loc xlink:label="segment" xlink:href="#issuer_SegmentedRevenue"/>'
            b'<calculationArc xlink:from="r" xlink:to="segment" weight="1"/>'
            b"</calculationLink>",
        )
        self.assertIn((M["RECIPES"][1][0], M["RECIPES"][1][1]), M["supported_recipes"](with_dimension, instance, "123", span))
        self.assertFalse(M["supported_recipes"](with_dimension, instance.replace(b">41<", b">42<"), "123", span))

        net_nonoperating = separate.replace(b"OtherNonoperatingIncomeExpense", b"NonoperatingIncomeExpense").replace(
            b"InterestExpenseNonoperating", b"InterestExpense"
        )
        net_instance = instance_with_interest.replace(b"OtherNonoperatingIncomeExpense", b"NonoperatingIncomeExpense").replace(
            b"InterestExpenseNonoperating", b"InterestExpense"
        )
        net_plus_interest = next(r for r in M["RECIPES"] if r[0] == "pretax-less-net-nonoperating-plus-interest")
        self.assertIn(net_plus_interest, M["supported_recipes"](net_nonoperating, net_instance, "123", span))
        self.assertNotIn(M["RECIPES"][0], M["supported_recipes"](net_nonoperating, net_instance, "123", span))

        extension_calculation = b"""<linkbase xmlns="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink">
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
</calculationLink></linkbase>"""
        extension_instance = b"""<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:xbrldi="http://xbrl.org/2006/xbrldi" xmlns:us-gaap="http://example/us-gaap" xmlns:issuer="http://example/issuer">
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
</xbrl>"""
        dynamic = M["extension_recipes"](extension_calculation)
        self.assertEqual(len(dynamic), 1)
        mixed = extension_calculation.replace(b"InterestAndOtherFinancialCharges", b"CostsAndExpensesOperatingAndNonoperating")
        self.assertFalse(M["extension_recipes"](mixed))
        self.assertEqual(
            dict(dynamic[0][1]),
            {M["PRETAX"]: 1, "NonoperatingIncomeExpense": -1, "issuer_InterestAndOtherFinancialCharges": 1},
        )
        self.assertTrue(M["supported_recipes"](extension_calculation, extension_instance, "123", span, dynamic))
        self.assertFalse(
            M["supported_recipes"](
                extension_calculation,
                extension_instance.replace(b"us-gaap:ServiceMember", b"us-gaap:DifferentMember"),
                "123",
                span,
                dynamic,
            )
        )
        self.assertFalse(
            M["supported_recipes"](extension_calculation, extension_instance.replace(b">60<", b">61<"), "123", span, dynamic)
        )

        statement = separate.replace(
            b"<calculationLink>", b'<calculationLink xlink:role="https://example.com/role/ConsolidatedStatementOfIncome">'
        )
        self.assertFalse(M["extension_recipes"](separate))
        standard = M["extension_recipes"](statement)
        self.assertEqual(len(standard), 1)
        self.assertEqual(
            dict(standard[0][1]),
            {M["PRETAX"]: 1, "OtherNonoperatingIncomeExpense": -1, "InterestExpenseNonoperating": 1},
        )
        self.assertTrue(M["supported_recipes"](separate, instance_with_interest, "123", span, standard))
        self.assertFalse(
            M["supported_recipes"](separate, instance_with_interest.replace(b">39<", b">40<"), "123", span, standard)
        )

        segment = separate.replace(
            b"<calculationLink>", b'<calculationLink xlink:role="https://example.com/role/SegmentReconciliation">'
        ).replace(b"InterestExpenseNonoperating", b"issuer_FinancingCharges")
        segment_link = b"<calculationLink" + segment.split(b"<calculationLink", 1)[1].split(b"</linkbase>", 1)[0]
        both = statement.replace(b"</linkbase>", segment_link + b"</linkbase>")
        self.assertEqual(M["extension_recipes"](both), standard)
        self.assertTrue(M["supported_recipes"](both, instance_with_interest, "123", span, standard))

        for tag in (
            "OtherNoninterestExpense",
            "InterestExpenseOperating",
            "EarningsBeforeInterestAndTaxes",
            "IncomeLossBeforeInvestmentIncomeAndIncomeTaxes",
        ):
            self.assertFalse(M["nonoperating_term"](tag), tag)
            amended = statement.replace(b"InterestExpenseNonoperating", tag.encode())
            terms = M["extension_recipes"](amended)
            self.assertTrue(all(tag not in dict(recipe) for _, recipe in terms), tag)

        for tag in (
            "InterestIncomeAndOther",
            "OtherExpenseAndIncome",
            "OtherExpenseIncomeNet",
            "OtherNoninterestExpense",
            "OtherDeductionsNet",
        ):
            ambiguous = statement.replace(b"us-gaap_InterestExpenseNonoperating", ("issuer_" + tag).encode())
            self.assertFalse(M["extension_recipes"](ambiguous), tag)


if __name__ == "__main__":
    unittest.main()
