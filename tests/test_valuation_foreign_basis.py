from datetime import datetime, timezone
import gzip
import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest

MODULE = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-foreign-basis.py"))


class ForeignBasisTests(unittest.TestCase):
    def test_foreign_share_and_currency_evidence_preserves_units_and_cutoff(self):
        ratio = MODULE["cover_ratio"]
        cover = lambda title: (
            "<html>Trading Symbol(s) Name of exchange "
            + title
            + " Securities registered or to be registered pursuant to Section 12(g)</html>"
        ).encode()
        self.assertEqual(
            ratio(cover("American Depositary Shares, each representing eight Ordinary Shares BABA New York Stock Exchange"), "BABA", "NYSE"),
            8,
        )
        self.assertEqual(
            ratio(cover("American Depositary Shares, each representing one Ordinary Share ARM The Nasdaq Stock Market LLC"), "ARM", "Nasdaq"),
            1,
        )
        self.assertEqual(ratio(cover("Ordinary shares ICLR Nasdaq Global Select Market"), "ICLR", "Nasdaq"), 1)
        self.assertIsNone(
            ratio(cover("Ordinary shares OTHER New York Stock Exchange Notes due 2030 GSK New York Stock Exchange"), "GSK", "NYSE")
        )
        self.assertIsNone(ratio(cover("American Depositary Shares BABA New York Stock Exchange"), "BABA", "NYSE"))

        underlying = (
            cover("Common Shares, par value NT$10.00 each* TSM New York Stock Exchange")
            + b" * Not for trading, but only in connection with the listing on the New York Stock Exchange, Inc. of American Depositary Shares."
        )
        self.assertEqual(ratio(underlying + b" Each ADS represents five (5) common shares.", "TSM", "NYSE"), 5)
        self.assertIsNone(ratio(underlying, "TSM", "NYSE"))
        self.assertIsNone(ratio(underlying + b" Each ADS represents five (2) common shares.", "TSM", "NYSE"))

        direct_listing = (
            cover("Ordinary Shares of $0.25 New York Stock Exchange")
            + b"The ordinary shares are traded on the NYSE. The corresponding trading symbol is AZN in each of the principal markets for trading in the shares."
        )
        self.assertEqual(ratio(direct_listing, "AZN", "NYSE"), 1)
        self.assertIsNone(ratio(direct_listing, "OTHER", "NYSE"))
        self.assertIsNone(ratio(direct_listing.replace(b"ordinary shares are traded", b"notes are traded"), "AZN", "NYSE"))

        stamp = lambda value: int(datetime.fromisoformat(value).replace(tzinfo=timezone.utc).timestamp())
        doc = {
            "chart": {
                "result": [
                    {
                        "meta": {"symbol": "EURUSD=X", "currency": "USD", "instrumentType": "CURRENCY"},
                        "timestamp": [stamp("2026-11-30"), stamp("2026-12-01"), stamp("2026-12-02")],
                        "indicators": {"quote": [{"close": [1.1, 1.2, 1.3]}]},
                    }
                ]
            }
        }
        self.assertEqual(MODULE["fx_rate"](doc, "EUR", "2026-12-02")[1], 1.2)
        self.assertIsNone(MODULE["fx_rate"](doc, "GBP", "2026-12-02"))
        self.assertIsNone(MODULE["fx_rate"](doc, "EUR", "2026-12-20"))

        voting = (
            b"The Company issued share capital as at 30 November 2026 consisted of 4,316,332,130 shares (Ordinary Shares), "
            b"of which 248,881,064 Ordinary Shares were held in Treasury. Therefore, the total number of voting rights in the Company is 4,067,451,066."
        )
        self.assertEqual(MODULE["voting_rights"](voting, "2026-12-02")["votingShares"], 4067451066)
        self.assertIsNone(MODULE["voting_rights"](voting.replace(b"4,067,451,066", b"4,067,451,067"), "2026-12-02"))
        self.assertIsNone(MODULE["voting_rights"](voting, "2027-06-02"))

        catalog = {
            "filings": {
                "recent": {
                    "form": ["6-K"],
                    "primaryDocDescription": ["TOTAL VOTING RIGHTS"],
                    "acceptanceDateTime": ["2026-12-01T15:07:57Z"],
                    "filingDate": ["2026-12-01"],
                    "accessionNumber": ["0001654954-26-010270"],
                    "primaryDocument": ["a3920f.htm"],
                }
            }
        }
        row = {"cik": "0001131399", "universeMarketCapUsdMillions": 218362}
        with tempfile.TemporaryDirectory() as temp:
            packet = Path(temp)
            (packet / "universe.json").write_text(json.dumps({"formation": "2026-12-02", "cutoffUtc": "2026-12-02T21:00:00+00:00"}))
            (packet / "public/foreign-voting").mkdir(parents=True)
            (packet / "public/foreign-voting/0001131399.html.gz").write_bytes(gzip.compress(voting))
            entry = {"sha256": hashlib.sha256(voting).hexdigest(), "accession": "0001654954-26-010270", "url": "https://example.test/filing"}
            manifest = {"files": {"foreign-voting/0001131399.html.gz": entry}}
            reconcile = MODULE["reconcile_adr_capitalization"]
            result = reconcile(packet, manifest, row, catalog, {"underlyingSharesPerListedShare": 2}, 2036500000, 50.6, "2026-12-02")
            self.assertLess(abs(result["reconciledCapitalizationUsdMillions"] - 103046.9), 0.01)
            self.assertIsNone(
                reconcile(
                    packet,
                    manifest,
                    {**row, "universeMarketCapUsdMillions": 103046.9},
                    catalog,
                    {"underlyingSharesPerListedShare": 2},
                    2036500000,
                    50.6,
                    "2026-12-02",
                )
            )
            self.assertIsNone(
                reconcile(packet, manifest, row, catalog, {"underlyingSharesPerListedShare": 2}, 3000000000, 50.6, "2026-12-02")
            )
            (packet / "universe.json").write_text(json.dumps({"formation": "2026-12-02", "cutoffUtc": "2026-12-01T14:00:00+00:00"}))
            self.assertIsNone(
                reconcile(packet, manifest, row, catalog, {"underlyingSharesPerListedShare": 2}, 2036500000, 50.6, "2026-12-02")
            )

            (packet / "universe.json").write_text(json.dumps({"formation": "2026-11-27", "cutoffUtc": "2026-11-27T18:00:00+00:00"}))
            annual_catalog = {
                "filings": {
                    "recent": {
                        "form": ["20-F", "20-F"],
                        "acceptanceDateTime": ["2026-11-27T19:00:00Z", "2026-02-01T13:00:00Z"],
                        "accessionNumber": ["0000000001-26-000002", "0000000001-26-000001"],
                        "primaryDocument": ["late.htm", "original.htm"],
                        "reportDate": ["2025-12-31", "2025-12-31"],
                    }
                }
            }
            old_cover = cover("Ordinary shares ICLR Nasdaq Global Select Market")
            (packet / "public/foreign-covers").mkdir()
            (packet / "public/foreign-covers/0000000001.html.gz").write_bytes(gzip.compress(old_cover))
            manifest["files"]["foreign-covers/0000000001.html.gz"] = {
                "sha256": hashlib.sha256(old_cover).hexdigest(),
                "accession": "0000000001-26-000001",
                "url": "https://example.test/cover",
            }
            statement = {
                "currency": "USD",
                "net": 50,
                "periods": {"current": {"revenue": 100, "operatingIncome": 20}, "prior": {"revenue": 90, "operatingIncome": 18}},
                "shares": {"current": 10, "prior": 9},
            }
            early = MODULE["normalize_foreign_basis"](
                packet, manifest, {"cik": "0000000001", "ticker": "ICLR", "exchange": "Nasdaq"}, annual_catalog, statement, "2026-11-27"
            )
            self.assertEqual(early["source"]["shareCover"]["accession"], "0000000001-26-000001")

    def test_foreign_valuation_applies_dated_depositary_ratio_change_once(self):
        normalize = MODULE["normalize_foreign_basis"]
        with tempfile.TemporaryDirectory() as tmp:
            packet = Path(tmp)
            (packet / "public/foreign-covers").mkdir(parents=True)
            raw = (
                b"<html>Trading Symbol(s) American Depositary Shares, each representing four ordinary shares EMBJ "
                b"New York Stock Exchange Securities registered or to be registered pursuant to Section 12(g)</html>"
            )
            (packet / "public/foreign-covers/0001355444.html.gz").write_bytes(gzip.compress(raw))
            manifest = {
                "files": {
                    "foreign-covers/0001355444.html.gz": {
                        "sha256": hashlib.sha256(raw).hexdigest(),
                        "accession": "0001628280-26-021824",
                        "url": "https://example.test/cover",
                    }
                }
            }
            catalog = {
                "filings": {
                    "recent": {
                        "form": ["20-F"],
                        "filingDate": ["2026-03-30"],
                        "acceptanceDateTime": ["2026-03-30T13:00:00Z"],
                        "accessionNumber": ["0001628280-26-021824"],
                        "primaryDocument": ["annual.htm"],
                        "reportDate": ["2025-12-31"],
                    }
                }
            }
            row = {"cik": "0001355444", "ticker": "EMBJ", "exchange": "NYSE"}
            statement = {
                "currency": "USD",
                "net": 50,
                "periods": {"current": {"revenue": 100, "operatingIncome": 20}, "prior": {"revenue": 90, "operatingIncome": 18}},
                "shares": {"current": 732, "prior": 728},
            }
            for day, expected in [("2026-11-15", 183), ("2026-11-16", 732)]:
                (packet / "universe.json").write_text(json.dumps({"formation": day, "cutoffUtc": day + "T21:00:00Z"}))
                result = normalize(packet, manifest, row, catalog, statement, day)
                self.assertEqual(result["shares"]["current"], expected)
                self.assertEqual("shareRatioChange" in result["source"], day == "2026-11-16")


if __name__ == "__main__":
    unittest.main()
