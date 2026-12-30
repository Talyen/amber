import gzip
import hashlib
import math
import runpy
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

MODULE = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-pro-forma-growth.py"))
growth = MODULE["pro_forma_growth"]
PERIODS = {"current": {"start": "2026-07-01", "end": "2026-09-30", "days": 92, "revenue": 200},
           "prior": {"start": "2025-07-01", "end": "2025-09-30", "days": 92, "revenue": 100}}


def row(start, end, value, kind="proForma", deal="Target", report="2026-09-30"):
    return {"kind": kind, "start": start, "end": end, "deal": deal, "value": value, "report": report, "filed": report}


class ProFormaGrowthTest(unittest.TestCase):
    def test_matching_quarters_measure_growth_without_the_deal(self):
        result = growth([row("2026-07-01", "2026-09-30", 210), row("2025-07-01", "2025-09-30", 180),
                         row("2025-01-01", "2025-09-30", 500)], PERIODS)
        self.assertEqual(result["basis"], "proForma")
        self.assertAlmostEqual(result["logGrowth"], math.log(210 / 180))

    def test_a_quarter_can_come_from_two_year_to_date_values(self):
        prior = [row("2025-01-01", "2025-09-30", 500), row("2025-01-01", "2025-06-30", 320, report="2026-06-30")]
        result = growth([row("2026-07-01", "2026-09-30", 210), *prior], PERIODS)
        self.assertEqual(result["priorRevenueUsd"], 180)

    def test_reported_revenue_stands_in_only_when_the_deal_was_owned_all_period(self):
        prior = ("2025-07-01", "2025-09-30", 180)
        result = growth([row(*prior, report="2026-06-30")], PERIODS)
        self.assertEqual((result["basis"], result["currentRevenueUsd"]), ("ownedThroughout", 200))
        self.assertIsNone(growth([row(*prior)], PERIODS))

    def test_acquired_revenue_is_removed_when_no_pro_forma_pair_exists(self):
        result = growth([row("2026-08-01", "2026-09-30", 70, "acquiree", "A"), row("2026-07-01", "2026-09-30", 20, "acquiree", "B"),
                         row("2026-01-01", "2026-09-30", 90, "acquiree", "C")], PERIODS)
        self.assertEqual(result["basis"], "acquireeRevenue")
        self.assertAlmostEqual(result["logGrowth"], math.log(110 / 100))

    def test_unusable_disclosures_leave_the_forecast_alone(self):
        self.assertIsNone(growth([], PERIODS))
        # Prior revenue below the reported figure cannot include the acquired business.
        self.assertIsNone(growth([row("2026-07-01", "2026-09-30", 210), row("2025-07-01", "2025-09-30", 90)], PERIODS))
        # Annual figures do not match a quarter.
        self.assertIsNone(growth([row("2025-01-01", "2025-12-31", 700), row("2026-01-01", "2026-12-31", 900)], PERIODS))

    def test_captured_instances_are_read_verified_and_backed_by_the_last_measurement(self):
        context = lambda name, start, end: (f'<context id="{name}"><entity><segment><x:explicitMember xmlns:x="x">co:Target</x:explicitMember>'
                                            f'</segment></entity><period><startDate>{start}</startDate><endDate>{end}</endDate></period></context>')
        raw = ('<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:g="g">'
               + context("a", "2026-07-01", "2026-09-30") + context("b", "2025-07-01", "2025-09-30")
               + '<g:BusinessAcquisitionsProFormaRevenue contextRef="a">210</g:BusinessAcquisitionsProFormaRevenue>'
               + '<g:BusinessAcquisitionsProFormaRevenue contextRef="b">180</g:BusinessAcquisitionsProFormaRevenue></xbrl>').encode()
        catalog = {"filings": {"recent": {"form": ["10-Q", "8-K"], "accessionNumber": ["1", "2"], "filingDate": ["2026-11-01"] * 2,
                   "reportDate": ["2026-09-30"] * 2, "primaryDocument": ["q.htm", "k.htm"],
                   "acceptanceDateTime": ["2026-11-01T20:00:00.000Z"] * 2}}}
        cutoff = datetime.fromisoformat("2026-12-01T21:00:00+00:00")
        filing = {"accession": "1"}
        name = "acquisition-instances/7-1.xml.gz"
        saved = {"filing": filing, "materialAcquisition": {"proForma": {"logGrowth": 0.1}}}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "public" / name
            path.parent.mkdir(parents=True)
            path.write_bytes(gzip.compress(raw))
            read = lambda entry, previous=None: MODULE["captured_growth"](folder, {"files": {name: entry}}, "7", catalog, cutoff, PERIODS, filing, previous)
            result = read({"sha256": hashlib.sha256(raw).hexdigest()})
            self.assertEqual((result["deal"], result["priorRevenueUsd"]), ("Target", 180))
            with self.assertRaises(ValueError):
                read({"sha256": "changed"})
            self.assertEqual(read({"unavailable": "http-503"}, saved), {"logGrowth": 0.1})
            self.assertIsNone(read({"unavailable": "http-503"}, {**saved, "filing": {"accession": "0"}}))


if __name__ == "__main__":
    unittest.main()
