import importlib.util
from pathlib import Path
import unittest


PATH = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-filing-scope-recovery.py"
SPEC = importlib.util.spec_from_file_location("bank_filing_scope", PATH)
REPLAY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REPLAY)
FOLLOWUP, RULES, SOURCE = REPLAY.FOLLOWUP, REPLAY.RULES, REPLAY.SOURCE
DAY = "2025-03-31"
START = "2025-01-01"
ACCESSION = "0000000001-25-000001"
DATING = ["In thousands", "March 31, 2025", "March 31, 2024"]


def table(*rows):
    return "<table>" + "".join("<tr>" + "".join(f"<td>{v}</td>" for v in row) + "</tr>" for row in rows) + "</table>"


def fact(value, unit):
    return {"units": {unit: [{"accn": ACCESSION, "start": START, "end": DAY, "val": value}]}}


class BankFilingScopeTests(unittest.TestCase):
    def test_combined_intangible_tag_must_be_in_the_dated_consolidated_row(self):
        context = ('<xbrli:context id="q"><xbrli:entity><xbrli:identifier>1</xbrli:identifier></xbrli:entity>'
                   '<xbrli:period><xbrli:instant>2025-03-31</xbrli:instant></xbrli:period></xbrli:context>'
                   '<xbrli:unit id="usd"><xbrli:measure>iso4217:USD</xbrli:measure></xbrli:unit>')
        item = ('<ix:nonfraction contextRef="q" name="us-gaap:IntangibleAssetsNetIncludingGoodwill" '
                'unitRef="usd" scale="3">40</ix:nonfraction>')
        raw = (context + table(DATING, ("Intangible assets, net", item, 30), ("Total assets", 1000, 800),
                               ("Total shareholders' equity", 250, 220),
                               ("Total liabilities and shareholders' equity", 1000, 800))).encode()
        facts = {"Assets": [1_000_000], "IntangibleAssetsNetIncludingGoodwill": [40_000]}
        result = RULES.tangible_fallback(FOLLOWUP, [(raw, "filing")], facts, "0000000001", DAY, 250_000, 1000, False)
        self.assertEqual(result["tangibleCommonEquity"], 210_000)
        for invalid in (raw.replace(b"2025-03-31", b"2024-03-31"),
                        raw.replace(b"IncludingGoodwill", b"ExcludingGoodwill"),
                        raw.replace(b"<xbrli:period>", b"<xbrli:scenario/><xbrli:period>")):
            self.assertIsNone(RULES.tangible_fallback(
                FOLLOWUP, [(invalid, "filing")], facts, "0000000001", DAY, 250_000, 1000, False))
        self.assertIsNone(RULES.tangible_fallback(
            FOLLOWUP, [(raw, "filing")], {**facts, "ServicingAsset": [2_000]}, "0000000001", DAY, 250_000, 1000, False))

    def test_basic_eps_scope_requires_current_period_amount_shares_and_eps(self):
        prose = ("<p>Basic earnings per common share data is calculated by dividing net income by the weighted average "
                 "number of common shares outstanding during the period.</p>")
        tables = table(("", "Three months ended March 31,", "Three months ended March 31,"),
                       ("In thousands", "2025", "2024"), ("Net income as reported", 75, 60),
                       ("Weighted average common shares outstanding", 2500, 2400),
                       ("Basic earnings per common share", "0.03", "0.03"))
        raw = (prose + tables).encode()
        facts = {"NetIncomeLoss": fact(75_000, "USD"),
                 "WeightedAverageNumberOfSharesOutstandingBasic": fact(2_500_000, "shares"),
                 "EarningsPerShareBasic": fact("0.03", "USD/shares")}
        proof = RULES.earnings_proof(SOURCE, FOLLOWUP.SUPPLEMENT, raw, facts, ACCESSION, START, DAY, 1)
        self.assertEqual(proof["amount"], 75_000)
        for invalid in (raw.replace(b"<td>2500</td>", b"<td>2499</td>"),
                        raw.replace(b"Three months ended", b"Six months ended"),
                        raw.replace(b"by dividing net income", b"by dividing diluted net income")):
            self.assertIsNone(RULES.earnings_proof(SOURCE, FOLLOWUP.SUPPLEMENT, invalid, facts, ACCESSION, START, DAY, 1))
        adjusted = {**facts, "PreferredStockDividendsAndOtherAdjustments": fact(100, "USD")}
        self.assertIsNone(RULES.earnings_proof(SOURCE, FOLLOWUP.SUPPLEMENT, raw, adjusted, ACCESSION, START, DAY, 1))

    def test_servicing_requires_a_fully_reconciled_other_intangible_schedule(self):
        schedule = table(DATING, ("Core deposit intangibles with finite lives", "", ""),
                         ("Gross carrying amount", 30, 25), ("Accumulated amortization", "(10)", "(10)"),
                         ("Net carrying amount", 20, 15), ("Total intangible assets", "", ""),
                         ("Gross carrying amount", 30, 25), ("Accumulated amortization", "(10)", "(10)"),
                         ("Total intangible assets, net", 20, 15))
        bridge = table(DATING, ("Total shareholders' equity", 300, 250),
                       ("Less: Non-convertible preferred stock", "(50)", "(30)"),
                       ("Less: intangible assets", "(90)", "(80)"),
                       ("(I) Total tangible common shareholders' equity", 160, 140),
                       ("(J) Total assets", 1000, 800))
        facts = {"Assets": [1_000_000], "Goodwill": [70_000], "IntangibleAssetsNetExcludingGoodwill": [20_000],
                 "ServicingAssetAtFairValueAmount": [25_000]}
        raw = (schedule + bridge).encode()
        result = RULES.tangible_fallback(FOLLOWUP, [(raw, "filing")], facts, "1", DAY, 250_000, 1000, False)
        self.assertEqual(result["tangibleCommonEquity"], 160_000)
        self.assertEqual(result["proof"]["retainedServicingCarryingValue"], 25_000)
        for invalid in (raw.replace(b"Core deposit", b"Mortgage servicing"),
                        raw.replace(b"<td>20</td>", b"<td>19</td>", 1),
                        raw.replace(b"<td>1000</td>", b"<td>1001</td>")):
            self.assertIsNone(RULES.tangible_fallback(FOLLOWUP, [(invalid, "filing")], facts, "1", DAY, 250_000, 1000, False))


if __name__ == "__main__":
    unittest.main()
