import gzip
from hashlib import sha256
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
from unittest.mock import patch
import unittest
from datetime import datetime

ROOT = Path(__file__).resolve().parents[1]
MOD = runpy.run_path(str(ROOT / "scripts/valuation-reviewed-issuers.py"))


class ReviewedIssuers(unittest.TestCase):
    def test_nvidia_exhibit_both_periods_and_share_basis(self):
        meta = MOD["NVDA"]
        data = gzip.decompress((ROOT / "research/valuation/reviewed-filings" / (meta["file"] + ".gz")).read_bytes())
        self.assertEqual(sha256(data).hexdigest(), meta["sha256"])
        release_tables = runpy.run_path(str(ROOT / "scripts/valuation-research-company-decision.py"))["release_tables"]
        periods, _, shares, net, _ = release_tables(data, meta)
        self.assertEqual((periods["current"]["revenue"], periods["current"]["operatingIncome"], shares[0], net),
                         (115844000000, 77520000000, 24186000000, 65287000000))
        self.assertEqual(periods["prior"]["end"], "2025-10-26")

    def test_newer_earnings_report_supersedes_reviewed_exhibit_only_after_acceptance(self):
        recent = {"form": ["8-K", "8-K"], "items": ["2.02,9.01", "2.02,9.01"], "accessionNumber": ["new", "old"],
                  "acceptanceDateTime": ["2026-12-03T21:01:00Z", "2026-11-17T21:00:00Z"]}
        catalog = {"filings": {"recent": recent}}
        cutoff = datetime.fromisoformat("2026-12-03T21:00:00+00:00")
        self.assertEqual(MOD["newest_release"](catalog, cutoff), "old")
        self.assertEqual(MOD["newest_release"](catalog, cutoff.replace(day=4)), "new")

    def test_alphabet_common_classes_require_two_closes_and_exclude_preferred(self):
        cik, symbols = MOD["REVIEWED"]["GOOGL"]
        cover = ['<xbrl><unit id="shares"><measure>shares</measure></unit>',
                 '<unit id="price"><divide><unitNumerator><measure>iso4217:USD</measure></unitNumerator>'
                 '<unitDenominator><measure>shares</measure></unitDenominator></divide></unit>']
        members = {"A":"us-gaap:CommonClassAMember", "B":"us-gaap:CommonClassBMember", "C":"goog:CapitalClassCMember"}
        for key in ("A", "B", "C", "all"):
            segment = (f'<segment><explicitMember dimension="us-gaap:StatementClassOfStockAxis">{members[key]}'
                       '</explicitMember></segment>') if key in members else ""
            cover.append(f'<context id="{key}"><entity><identifier>{cik}</identifier>{segment}</entity>'
                         '<period><instant>2026-09-30</instant></period></context>')
        for key, units in {"A":60_000_000, "B":10_000_000, "C":30_000_000}.items():
            cover.append(f'<EntityCommonStockSharesOutstanding contextRef="{key}" unitRef="shares">{units}</EntityCommonStockSharesOutstanding>')
        for ticker, title in {"GOOGL":"class A common stock", "GOOG":"class C capital stock",
                              "GOOGM":"preferred", "GOOGN":"preferred"}.items():
            cover.extend(f'<{tag} contextRef="{ticker}">{text}</{tag}>' for tag, text in
                         (("TradingSymbol",ticker),("Security12bTitle",title),("SecurityExchangeName","NASDAQ")))
        cover.append('<PreferredStockSharesOutstanding contextRef="all" unitRef="shares">100000</PreferredStockSharesOutstanding>'
                     '<PreferredStockLiquidationPreference contextRef="all" unitRef="price">50</PreferredStockLiquidationPreference></xbrl>')
        xml = "".join(cover).encode()
        filing = dict(periodEnd="2026-09-30", filed="2026-10-27", accession="example")
        filename = f"covers/{cik}.xml.gz"
        manifest = dict(formation="2026-12-03", files={filename: dict(accession="example", sha256=sha256(xml).hexdigest(), url="cover")})
        row = dict(ticker="GOOGL", cik=cik, exchange="NASDAQ", universeMarketCapUsdMillions=1100)
        listings = [dict(ticker=s) for s in symbols]
        calculate = MOD["common_equity"]
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            (directory / "public/covers").mkdir(parents=True)
            (directory / "public" / filename).write_bytes(gzip.compress(xml))
            actual = calculate(directory, manifest, row, filing, listings, lambda *_: None)
            self.assertIsNone(actual)
            manifest["files"]["chart/GOOG.json.gz"] = {"url": "class-c-close"}
            with patch.dict(calculate.__globals__, {"PRICE": lambda px, *args: (px, None) if px else (None, "missing")}):
                for class_c_price in (15, None):
                    actual = calculate(directory, manifest, row, filing, listings,
                                       lambda _p, _m, _kind, symbol: 10 if symbol == "GOOGL" else class_c_price)
                    if class_c_price is None:
                        self.assertIsNone(actual)
                    else:
                        self.assertEqual(actual["commonCapitalizationUsd"], 1_150_000_000)
                        self.assertEqual(actual["preferredClaimUsdUpperBound"], 5_000_000)
