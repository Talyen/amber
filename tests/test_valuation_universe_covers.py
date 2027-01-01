"""Share-class qualification keeps the original SEC cover evidence."""
import gzip
import hashlib
import json
from pathlib import Path
from _valuation_loader import load_script
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
MODULE = load_script("valuation-universe-covers.py")
verified_cover = MODULE["verified_cover"]
preferred_claim_evidence = MODULE["preferred_claim_evidence"]
ISSUER = "0000000001"
ROW = {"cik": ISSUER, "ticker": "EXM", "exchange": "NYSE"}
FILING = {"periodEnd": "2023-07-01", "acceptedAt": "2023-08-03T21:00:00+00:00",
          "accession": "0000000001-23-000001"}


def cover(other_title="5% Senior Notes due 2028", other_ticker="EXM28", registrant="Example Inc."):
    return f'''<xbrl>
      <EntityCentralIndexKey>{ISSUER}</EntityCentralIndexKey><DocumentPeriodEndDate>2023-07-01</DocumentPeriodEndDate>
      <EntityRegistrantName>{registrant}</EntityRegistrantName>
      <context id="common"><entity><identifier>{ISSUER}</identifier></entity></context>
      <context id="other"><entity><identifier>{ISSUER}</identifier></entity></context>
      <context id="shares"><entity><identifier>{ISSUER}</identifier></entity><period><instant>2023-07-15</instant></period></context>
      <unit id="s"><measure>shares</measure></unit>
      <EntityCommonStockSharesOutstanding contextRef="shares" unitRef="s">100</EntityCommonStockSharesOutstanding>
      <Security12bTitle contextRef="common">Common stock</Security12bTitle>
      <TradingSymbol contextRef="common">EXM</TradingSymbol>
      <SecurityExchangeName contextRef="common">NYSE</SecurityExchangeName>
      <Security12bTitle contextRef="other">{other_title}</Security12bTitle>
      <TradingSymbol contextRef="other">{other_ticker}</TradingSymbol>
      <SecurityExchangeName contextRef="other">NYSE</SecurityExchangeName>
    </xbrl>'''.encode()


class CoverQualificationTest(unittest.TestCase):
    def check(self, raw, listed=()):
        with tempfile.TemporaryDirectory() as directory:
            packet = Path(directory)
            file = packet / "public/covers" / f"{ISSUER}.xml.gz"
            file.parent.mkdir(parents=True)
            file.write_bytes(gzip.compress(raw))
            entry = {"url": "https://www.sec.gov/Archives/test.xml",
                     "sha256": hashlib.sha256(raw).hexdigest(), "accession": FILING["accession"]}
            manifest = {"files": {f"covers/{ISSUER}.xml.gz": entry}}
            result = verified_cover(packet, manifest, ROW, FILING, listed)
            file.write_bytes(gzip.compress(raw + b" "))
            with self.assertRaises(ValueError):
                verified_cover(packet, manifest, ROW, FILING)
            return result

    def test_common_shares_and_explicit_debt_are_eligible(self):
        for title in (
            "5% Senior Notes due 2028",
            "Example Inc. 0.800% Global Notes due March 4, 2030",
            "Example\xa0Inc. Floating Rate Global Notes due September 16, 2027",
            "2017 Series E 5.25% Junior Subordinated Debentures due 2077",
            "5.75% Junior Subordinated Notes Due 2079, $25 par value",
        ):
            with self.subTest(title=title):
                self.assertEqual(self.check(cover(title))["accession"], FILING["accession"])

    def test_preferred_shares_are_distinct_from_the_direct_common_class(self):
        for title in ("6.5% Series D mandatory convertible preferred stock",
                      "Depositary shares each representing a 1/2000 interest in preferred stock"):
            with self.subTest(title=title):
                self.assertEqual(self.check(cover(title))["accession"], FILING["accession"])

    def test_second_common_class_and_ambiguous_securities_are_withheld(self):
        for title in ("Class B common stock", "Convertible notes due 2028",
                      "2.0% Exchangeable Subordinated Debentures due 2029",
                      "Other Corp. 5% Senior Notes due 2028",
                      "Preferred stock and common stock warrants", "Corporate units"):
            with self.subTest(title=title):
                self.assertIsNone(self.check(cover(title)))

    def test_unlisted_class_is_counted_and_must_be_in_the_diluted_shares(self):
        def classes(second="us-gaap:CommonClassBMember", day="2023-07-15"):
            def counted(name, member, date, amount):
                return (f'<context id="{name}"><entity><identifier>{ISSUER}</identifier><segment><explicitMember '
                        f'dimension="us-gaap:StatementClassOfStockAxis">{member}</explicitMember></segment></entity>'
                        f'<period><instant>{date}</instant></period></context>'
                        f'<EntityCommonStockSharesOutstanding contextRef="{name}" unitRef="s">{amount}</EntityCommonStockSharesOutstanding>')
            total = b'<EntityCommonStockSharesOutstanding contextRef="shares" unitRef="s">100</EntityCommonStockSharesOutstanding>'
            split = counted("a", "us-gaap:CommonStockMember", "2023-07-15", 90) + counted("b", second, day, 10)
            return cover().replace(total, split.encode()).replace(
                b"<xbrl>", b'<xbrl xmlns="http://www.xbrl.org/2003/instance">')
        found = self.check(classes())
        self.assertEqual(sum(found["commonClasses"]["shares"].values()), 100)
        covers = MODULE["covers_every_class"]
        self.assertTrue(covers(found, 101))
        self.assertFalse(covers(found, 90))
        self.assertFalse(covers(found, 150))
        self.assertTrue(covers(None, 1) and covers({"accession": "a"}, 1))
        self.assertIsNotNone(self.check(classes(), {"EXM", "EXM28"}))
        self.assertEqual(MODULE["normalized_symbol"]("F-PB"), MODULE["normalized_symbol"]("FPRB"))
        self.assertIsNone(self.check(classes(), {"EXM", "EXMP"}))
        self.assertIsNone(self.check(classes(second="us-gaap:SeriesAPreferredStockMember")))
        self.assertIsNone(self.check(classes(day="2023-07-20")))


class PreferredClaimTest(unittest.TestCase):
    def fact(self, tag, amount, unit="USD"):
        return {tag: {"units": {unit: [{"accn": FILING["accession"],
                                         "end": FILING["periodEnd"], "val": amount}]}}}

    def test_small_nonpar_claim_is_admitted_and_evidence_retained(self):
        cover = {"preferredSecurities": ["6% preferred stock"], "preferredParValueUsd": 500}
        tree = self.fact("PreferredStockValue", 4_954_000_000)
        evidence = preferred_claim_evidence(tree, FILING, 324_000, cover)
        self.assertEqual(evidence["amountUsd"], 4_954_000_000)
        self.assertEqual(evidence["tag"], "PreferredStockValue")

    def test_material_par_ambiguous_and_undated_claims_are_withheld(self):
        cover = {"preferredSecurities": ["7% preferred stock"], "preferredParValueUsd": 26_000}
        self.assertIsNone(preferred_claim_evidence(self.fact("PreferredStockValue", 26_000), FILING, 18_189, cover))
        self.assertIsNone(preferred_claim_evidence(self.fact("PreferredStockValue", 26_000), FILING, 18_189,
                                                  {"preferredSecurities": ["preferred stock"]}))
        self.assertIsNone(preferred_claim_evidence(self.fact("PreferredStockValue", 2_235_105_000), FILING, 9_879, cover))
        tree = self.fact("PreferredStockValue", 200)
        tree["PreferredStockValue"]["units"]["USD"][0]["accn"] = "earlier"
        self.assertIsNone(preferred_claim_evidence(tree, FILING, 1, cover))
        self.assertIsNone(preferred_claim_evidence(self.fact("PreferredStockValue", 2_000), FILING, 1,
                                                  {"preferredSecurities": ["series A", "series B"]}))

    def test_liquidation_value_takes_precedence_over_smaller_par(self):
        cover = {"preferredSecurities": ["preferred stock"], "preferredParValueUsd": 10}
        tree = self.fact("PreferredStockValue", 10)
        tree.update(self.fact("PreferredStockLiquidationPreferenceValue", 1_485_000_000))
        evidence = preferred_claim_evidence(tree, FILING, 33_649, cover)
        self.assertEqual(evidence["tag"], "PreferredStockLiquidationPreferenceValue")
        self.assertEqual(evidence["amountUsd"], 1_485_000_000)
        tree.update(self.fact("PreferredStockCarryingValue", 2_000_000_000))
        self.assertIsNone(preferred_claim_evidence(tree, FILING, 33_649, cover))


if __name__ == "__main__":
    unittest.main()
