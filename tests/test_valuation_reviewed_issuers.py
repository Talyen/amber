import gzip
from hashlib import sha256
from pathlib import Path
import runpy
import unittest
from datetime import datetime

ROOT = Path(__file__).resolve().parents[1]
MOD = runpy.run_path(str(ROOT / "scripts/valuation-reviewed-issuers.py"))


class ReviewedIssuers(unittest.TestCase):
    def test_nvidia_exhibit_both_periods_and_share_basis(self):
        meta = MOD["NVDA"]
        data = gzip.decompress((ROOT / "research/valuation/reviewed-filings" / (meta["file"] + ".gz")).read_bytes())
        self.assertEqual(sha256(data).hexdigest(), meta["sha256"])
        periods, _, shares, net, _ = MOD["RELEASE"]["release_tables"](data, meta)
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
