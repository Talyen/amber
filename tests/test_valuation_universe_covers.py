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
verified_cover = runpy.run_path(str(SCRIPTS / "valuation-universe-covers.py"))["verified_cover"]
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


if __name__ == "__main__":
    unittest.main()
