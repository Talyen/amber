"""Filing evidence that closes a coverage gap must fail closed when it stops matching."""
from pathlib import Path
import runpy
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
BANK = runpy.run_path(str(SCRIPTS / "valuation-bank-packet.py"))
SHARES = runpy.run_path(str(SCRIPTS / "valuation-share-basis.py"))
RECONCILE = runpy.run_path(str(SCRIPTS / "valuation-reconcile-operating-income.py"))
PRETAX = "us-gaap_" + RECONCILE["PRETAX"]


class VerifiedBankIntangibles(unittest.TestCase):
    accession, end, cik = "0001628280-26-069523", "2026-09-30", "0000019617"

    def tags(self, goodwill=52_717_000_000):
        def usd(value):
            return {"units": {"USD": [{"val": value, "accn": self.accession, "end": self.end}]}}
        return {"StockholdersEquity": usd(372_368_000_000), "PreferredStockValue": usd(21_040_000_000),
                "Goodwill": usd(goodwill)}

    def test_reviewed_balance_completes_untagged_filing(self):
        value, evidence = BANK["tangible_equity"](self.tags(), self.accession, self.end, self.cik)
        self.assertEqual(value, 296_233_000_000)
        self.assertEqual(evidence["intangibles"]["otherIntangiblesUsd"], 2_378_000_000)

    def test_unreviewed_or_changed_filing_stays_withheld(self):
        for tags, accession, cik in ((self.tags(goodwill=52_718_000_000), self.accession, self.cik),
                                     (self.tags(), self.accession, "0000072971"),
                                     (self.tags(), self.accession, None)):
            with self.assertRaises(BANK["Unavailable"]):
                BANK["tangible_equity"](tags, accession, self.end, cik)

    def test_every_reviewed_balance_names_its_filing(self):
        for cik, filings in BANK["VERIFIED_INTANGIBLES"].items():
            for accession, entry in filings.items():
                self.assertIn(f"/{int(cik)}/{accession.replace('-', '')}/", entry["source"])
                self.assertGreater(entry["goodwillUsd"], entry["otherIntangiblesUsd"])


class ListedClassShares(unittest.TestCase):
    filing = {"accession": "a", "filed": "2026-11-05"}
    periods = {"current": {"start": "2025-10-01", "end": "2026-09-30"},
               "prior": {"start": "2024-10-01", "end": "2025-09-30"}}

    def shares(self, prior_eps="10.20", symbol="V", dimension="us-gaap:StatementClassOfStockAxis", cover="a1"):
        def context(name, member, span):
            return (f'<context id="{name}"><entity><identifier>0001403161</identifier><segment>'
                    f'<explicitMember dimension="{dimension}">{member}</explicitMember></segment></entity>'
                    f'<period><startDate>{span["start"]}</startDate><endDate>{span["end"]}</endDate></period></context>')
        instance = '<xbrl xmlns="http://www.xbrl.org/2003/instance">' + "".join((
            context("a1", "us-gaap:CommonClassAMember", self.periods["current"]),
            context("a0", "us-gaap:CommonClassAMember", self.periods["prior"]),
            context("c1", "us-gaap:CommonClassCMember", self.periods["current"]),
            '<context id="d"><entity><identifier>0001403161</identifier></entity></context>',
            f'<TradingSymbol contextRef="{cover}">{symbol}</TradingSymbol>',
            *(f'<WeightedAverageNumberOfDilutedSharesOutstanding contextRef="{ref}" decimals="-6">{count}'
              '</WeightedAverageNumberOfDilutedSharesOutstanding>'
              for ref, count in (("a1", 1907000000), ("a0", 1966000000), ("c1", 12000000))),
            *(f'<EarningsPerShareDiluted contextRef="{ref}" decimals="2">{eps}</EarningsPerShareDiluted>'
              for ref, eps in (("a1", "12.32"), ("a0", prior_eps), ("c1", "49.30"))),
        )) + "</xbrl>"
        tree = {"NetIncomeLoss": {"units": {"USD": [
            {"accn": "a", "filed": "2026-11-05", "val": value, **self.periods[term]}
            for term, value in (("current", 23504000000), ("prior", 20058000000))]}}}
        return SHARES["listed_class_shares"](instance.encode(), "0001403161", "V", self.filing, self.periods, tree)

    def test_as_converted_class_covers_all_net_income(self):
        result = self.shares()
        self.assertEqual((result["current"], result["prior"]), (1907000000, 1966000000))
        self.assertEqual(result["classEvidence"]["class"], "us-gaap:CommonClassAMember")

    def test_symbol_without_a_class_uses_the_only_class_that_covers_net_income(self):
        self.assertEqual(self.shares(cover="d"), self.shares())
        self.assertIsNone(self.shares(cover="d", symbol="VV"))
        self.assertIsNone(self.shares(cover="d", prior_eps="9.10"))

    def test_partial_or_unidentified_class_is_rejected(self):
        self.assertIsNone(self.shares(prior_eps="9.10"))
        self.assertIsNone(self.shares(symbol="VV"))
        self.assertIsNone(self.shares(dimension="us-gaap:StatementEquityComponentsAxis"))


class ReviewedNonoperatingLine(unittest.TestCase):
    span = ("2026-07-01", "2026-09-30")

    def run_issuer(self, issuer, other=-109):
        arcs = ((PRETAX, 1, "us-gaap_GrossProfit"), (PRETAX, -1, "ibm_ExpenseAndIncomeOther"),
                ("ibm_ExpenseAndIncomeOther", 1, "us-gaap_SellingGeneralAndAdministrativeExpense"),
                ("ibm_ExpenseAndIncomeOther", 1, "us-gaap_ResearchAndDevelopmentExpense"),
                ("ibm_ExpenseAndIncomeOther", -1, "ibm_IntellectualPropertyAndCustomDevelopmentIncome"),
                ("ibm_ExpenseAndIncomeOther", 1, "ibm_OtherExpenseAndIncome"),
                ("ibm_ExpenseAndIncomeOther", 1, "us-gaap_InterestExpense"))
        names = sorted({name for parent, _, child in arcs for name in (parent, child)})
        document = RECONCILE["ElementTree"].fromstring(
            '<linkbase xmlns:xlink="http://www.w3.org/1999/xlink">'
            '<calculationLink xlink:role="http://www.ibm.com/role/CONSOLIDATEDINCOMESTATEMENT">'
            + "".join(f'<loc xlink:label="{n}" xlink:href="x#{n}"/>' for n in names)
            + "".join(f'<calculationArc xlink:from="{p}" xlink:to="{c}" weight="{w}"/>' for p, w, c in arcs)
            + "</calculationLink></linkbase>")
        values = {PRETAX: 2497, "us-gaap_GrossProfit": 9714, "ibm_ExpenseAndIncomeOther": 7217,
                  "us-gaap_SellingGeneralAndAdministrativeExpense": 4620,
                  "us-gaap_ResearchAndDevelopmentExpense": 2378,
                  "ibm_IntellectualPropertyAndCustomDevelopmentIncome": 164,
                  "ibm_OtherExpenseAndIncome": other, "us-gaap_InterestExpense": 491}
        facts = {(name, self.span): {(value, 0.5)} for name, value in values.items()}
        reviewed = RECONCILE["REVIEWED_NONOPERATING"].get(issuer, frozenset())
        recipes = RECONCILE["extension_recipes_from_statement"](document, reviewed)
        verified = RECONCILE["supported_statement_recipes"](document, facts, [self.span], recipes, reviewed)
        return [sum(weight * values[tag if "_" in tag else "us-gaap_" + tag] for tag, weight in recipe)
                for (_, recipe), spans in verified.items() if spans]

    def test_ibm_other_line_is_excluded_from_operating_income(self):
        self.assertEqual(self.run_issuer(51143), [2497 + 491 - 109])

    def test_other_issuers_and_unreconciled_statements_stay_withheld(self):
        self.assertEqual(self.run_issuer(1), [])
        self.assertEqual(self.run_issuer(51143, other=-300), [])


class MissingCompanyFactsInstanceFallback(unittest.TestCase):
    filing = {"accession": "0000745732-26-000050", "filed": "2026-12-07", "form": "10-Q", "periodEnd": "2026-10-31"}

    def instance(self, op_extra=""):
        return (
            '<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:us-gaap="http://fasb.org/us-gaap/2025">'
            '<context id="c1"><entity><identifier>0000745732</identifier></entity>'
            '<period><startDate>2026-08-02</startDate><endDate>2026-10-31</endDate></period></context>'
            '<context id="c0"><entity><identifier>0000745732</identifier></entity>'
            '<period><startDate>2025-08-03</startDate><endDate>2025-11-01</endDate></period></context>'
            '<context id="i1"><entity><identifier>0000745732</identifier></entity>'
            '<period><instant>2026-10-31</instant></period></context>'
            '<unit id="usd"><measure>iso4217:USD</measure></unit>'
            '<unit id="sh"><measure>shares</measure></unit>'
            '<us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax contextRef="c1" unitRef="usd" decimals="-3">6255954000</us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax>'
            '<us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax contextRef="c0" unitRef="usd" decimals="-3">5600000000</us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax>'
            '<us-gaap:OperatingIncomeLoss contextRef="c1" unitRef="usd" decimals="-3">766787000</us-gaap:OperatingIncomeLoss>'
            f'{op_extra}'
            '<us-gaap:OperatingIncomeLoss contextRef="c0" unitRef="usd" decimals="-3">648498000</us-gaap:OperatingIncomeLoss>'
            '<us-gaap:NetIncomeLoss contextRef="c1" unitRef="usd" decimals="-3">606321000</us-gaap:NetIncomeLoss>'
            '<us-gaap:Assets contextRef="i1" unitRef="usd" decimals="-3">15000000000</us-gaap:Assets>'
            '<us-gaap:WeightedAverageNumberOfDilutedSharesOutstanding contextRef="c1" unitRef="sh" decimals="-3">325000000</us-gaap:WeightedAverageNumberOfDilutedSharesOutstanding>'
            '<us-gaap:WeightedAverageNumberOfDilutedSharesOutstanding contextRef="c0" unitRef="sh" decimals="-3">330000000</us-gaap:WeightedAverageNumberOfDilutedSharesOutstanding>'
            '</xbrl>'
        ).encode()

    def test_missing_accession_is_recovered_from_verified_instance(self):
        prior_only = {"OperatingIncomeLoss": {"units": {"USD": [
            {"accn": "0000745732-26-000041", "filed": "2026-09-01", "start": "2026-05-03", "end": "2026-08-01", "val": 1103618000}
        ]}}}
        merged, used = RECONCILE["merge_missing_accession_facts"](prior_only, self.instance(), "0000745732", self.filing)
        self.assertTrue(used)
        current_ops = [r["val"] for r in merged["OperatingIncomeLoss"]["units"]["USD"]
                       if r["accn"] == self.filing["accession"] and r["end"] == "2026-10-31"]
        self.assertEqual(current_ops, [766787000.0])
        self.assertEqual(merged["Assets"]["units"]["USD"][0]["val"], 15000000000.0)
        self.assertEqual(len(merged["WeightedAverageNumberOfDilutedSharesOutstanding"]["units"]["shares"]), 2)

    def test_present_accession_is_not_overwritten_and_conflicts_fail_closed(self):
        present = {"OperatingIncomeLoss": {"units": {"USD": [
            {"accn": self.filing["accession"], "filed": "2026-12-07", "start": "2026-08-02", "end": "2026-10-31", "val": 700000000}
        ]}}}
        merged, used = RECONCILE["merge_missing_accession_facts"](present, self.instance(), "0000745732", self.filing)
        self.assertFalse(used)
        self.assertEqual(merged, present)
        conflict = self.instance('<us-gaap:OperatingIncomeLoss contextRef="c1" unitRef="usd" decimals="-3">799000000</us-gaap:OperatingIncomeLoss>')
        tree = RECONCILE["instance_us_gaap_fact_tree"](conflict, "0000745732", self.filing)
        current_ops = [r for r in tree.get("OperatingIncomeLoss", {}).get("units", {}).get("USD", []) if r["end"] == "2026-10-31"]
        self.assertEqual(current_ops, [])


class LiveCikResolution(unittest.TestCase):
    def test_reorganized_issuer_adopts_unique_sec_directory_cik(self):
        universe = runpy.run_path(str(SCRIPTS / "valuation-universe-public.py"))
        resolve = universe["resolve_live_cik"]
        by_ticker = {
            "SYY": [{"cik": 2134688, "ticker": "SYY", "exchange": "NYSE"}],
            "DUP": [
                {"cik": 111, "ticker": "DUP", "exchange": "NYSE"},
                {"cik": 222, "ticker": "DUP", "exchange": "Nasdaq"},
            ],
        }
        # Stale pre-reorganization CIK adopts the unique live SEC directory CIK.
        self.assertEqual(resolve("SYY", {"SYY": "0000096021"}, by_ticker), 2134688)
        # Ambiguous ticker with multiple SEC entries keeps the known CIK (fail-closed).
        self.assertEqual(resolve("DUP", {"DUP": "0000000999"}, by_ticker), "0000000999")
        # Matching known CIK is preserved.
        self.assertEqual(resolve("DUP", {"DUP": "0000000111"}, by_ticker), "0000000111")


if __name__ == "__main__":
    unittest.main()
