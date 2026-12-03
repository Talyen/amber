"""Share-class qualification keeps the original SEC cover evidence."""
import gzip
import hashlib
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
MODULE = runpy.run_path(str(SCRIPTS / "valuation-universe-covers.py"))
verified_cover = MODULE["verified_cover"]
preferred_claim_evidence = MODULE["preferred_claim_evidence"]
ISSUER = "0000000001"
ROW = {"cik": ISSUER, "ticker": "EXM", "exchange": "NYSE"}
FILING = {"periodEnd": "2023-07-01", "acceptedAt": "2023-08-03T21:00:00+00:00",
          "accession": "0000000001-23-000001"}


def cover(other_title="5% Senior Notes due 2028", other_ticker="EXM28"):
    return f'''<xbrl>
      <EntityCentralIndexKey>{ISSUER}</EntityCentralIndexKey><DocumentPeriodEndDate>2023-07-01</DocumentPeriodEndDate>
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
    def check(self, raw):
        with tempfile.TemporaryDirectory() as directory:
            packet = Path(directory)
            file = packet / "public/covers" / f"{ISSUER}.xml.gz"
            file.parent.mkdir(parents=True)
            file.write_bytes(gzip.compress(raw))
            entry = {"url": "https://www.sec.gov/Archives/test.xml",
                     "sha256": hashlib.sha256(raw).hexdigest(), "accession": FILING["accession"]}
            manifest = {"files": {f"covers/{ISSUER}.xml.gz": entry}}
            result = verified_cover(packet, manifest, ROW, FILING)
            file.write_bytes(gzip.compress(raw + b" "))
            with self.assertRaises(ValueError):
                verified_cover(packet, manifest, ROW, FILING)
            return result

    def test_common_shares_and_explicit_debt_are_eligible(self):
        self.assertEqual(self.check(cover())["accession"], FILING["accession"])

    def test_preferred_shares_are_distinct_from_the_direct_common_class(self):
        for title in ("6.5% Series D mandatory convertible preferred stock",
                      "Depositary shares each representing a 1/2000 interest in preferred stock"):
            with self.subTest(title=title):
                self.assertEqual(self.check(cover(title))["accession"], FILING["accession"])

    def test_second_common_class_and_ambiguous_securities_are_withheld(self):
        for title in ("Class B common stock", "Convertible notes due 2028",
                      "Preferred stock and common stock warrants", "Corporate units"):
            with self.subTest(title=title):
                self.assertIsNone(self.check(cover(title)))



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
