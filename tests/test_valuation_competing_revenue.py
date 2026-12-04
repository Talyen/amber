"""The consolidated income statement determines which comparable revenue to use."""
from pathlib import Path
import runpy
import unittest

MODULE = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-reconcile-operating-income.py"))
competing = MODULE["CONSOLIDATED_REVENUE"]["competing_revenue_facts"]
verify = MODULE["verify_competing_revenue"]
CONTRACTS = "RevenueFromContractWithCustomerExcludingAssessedTax"
PERIODS = {"revenueTag": CONTRACTS,
           "current": {"start": "2026-07-01", "end": "2026-09-30", "revenue": 80, "operatingIncome": 10},
           "prior": {"start": "2025-07-01", "end": "2025-09-30", "revenue": 70, "operatingIncome": 8}}


def calculation(top="us-gaap_Revenues", parent="us-gaap_GrossProfit", role="ConsolidatedStatementsOfIncome"):
    return f'''<linkbase xmlns:xlink="http://www.w3.org/1999/xlink"><calculationLink xlink:role="https://example.com/{role}">
      <loc xlink:label="op" xlink:href="#us-gaap_OperatingIncomeLoss"/>
      <loc xlink:label="subtotal" xlink:href="#{parent}"/><loc xlink:label="sales" xlink:href="#{top}"/>
      <calculationArc xlink:from="op" xlink:to="subtotal" weight="1"/>
      <calculationArc xlink:from="subtotal" xlink:to="sales" weight="1"/></calculationLink></linkbase>'''.encode()


def instance():
    rows = []
    for term, revenue in (("current", 100), ("prior", 90)):
        p = PERIODS[term]
        rows.append(f'''<context id="{term}"><entity><identifier>123</identifier></entity>
          <period><startDate>{p['start']}</startDate><endDate>{p['end']}</endDate></period></context>''')
        for tag, value in (("OperatingIncomeLoss", p["operatingIncome"]), ("Revenues", revenue), (CONTRACTS, p["revenue"])):
            rows.append(f'<us-gaap:{tag} contextRef="{term}" unitRef="usd" decimals="INF">{value}</us-gaap:{tag}>')
    return ('<xbrl xmlns:us-gaap="urn:gaap"><unit id="usd"><measure>USD</measure></unit>' +
            ''.join(rows) + '</xbrl>').encode()


class CompetingRevenueTest(unittest.TestCase):
    def test_conflict_on_comparative_period_alone(self):
        prior = PERIODS["prior"]
        fact = {"accn": "a", "start": prior["start"], "end": prior["end"], "val": 90}
        tree = {"Revenues": {"units": {"USD": [fact]}}}
        self.assertTrue(competing(tree, {"accession": "a"}, PERIODS, MODULE["REVENUE"]))
        self.assertFalse(competing(tree, {"accession": "b"}, PERIODS, MODULE["REVENUE"]))
        fact["val"] = prior["revenue"]
        self.assertFalse(competing(tree, {"accession": "a"}, PERIODS, MODULE["REVENUE"]))

    def test_statement_can_confirm_either_tag(self):
        for tag, expected in (("Revenues", [100, 90]), (CONTRACTS, [80, 70])):
            result = verify(PERIODS, calculation("us-gaap_" + tag), instance(), "123", False)
            self.assertEqual(result["revenueTag"], tag)
            self.assertEqual([result[term]["revenue"] for term in ("current", "prior")], expected)

    def test_conflict_needs_primary_consolidated_evidence_for_both_periods(self):
        for calc, raw in ((None, instance()), (b"<broken", instance()), (calculation(role="SegmentDetails"), instance()),
                          (calculation(parent="issuer_TotalOperatingRevenue"), instance()),
                          (calculation(), instance().replace(b">8<", b">9<")),
                          (calculation(), instance().replace(b'contextRef="prior"', b'contextRef="elsewhere"'))):
            self.assertIsNone(verify(PERIODS, calc, raw, "123", False))

    def test_separately_added_revenue_stream_is_not_a_total(self):
        calc = calculation("us-gaap_" + CONTRACTS).replace(b"</calculationLink>", b'''
          <loc xlink:label="rent" xlink:href="#issuer_RentalRevenue"/>
          <calculationArc xlink:from="subtotal" xlink:to="rent" weight="1"/></calculationLink>''')
        self.assertIsNone(verify(PERIODS, calc, instance(), "123", False))
