from datetime import datetime, timezone
import gzip
import hashlib
import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[1]
SHARE_BASIS = runpy.run_path(str(ROOT / "scripts/valuation-share-basis.py"))
PUBLIC_PACKET = runpy.run_path(str(ROOT / "scripts/valuation-research-company-public-packet.py"))
UNIVERSE_OPERATING = runpy.run_path(str(ROOT / "scripts/valuation-universe-operating.py"))


class ShareBasisAndChartCaptureTests(unittest.TestCase):
    def test_chart_capture_retries_incomplete_close_and_preserves_source(self):
        capture = PUBLIC_PACKET["capture_chart"]
        capture.__globals__["sleep"] = lambda _: None
        mark = SHARE_BASIS["price_mark"]

        stamp = int(datetime(2026, 12, 2, 15, 0, tzinfo=timezone.utc).timestamp())

        def document(close, volume):
            return {
                "chart": {
                    "result": [
                        {
                            "meta": {
                                "symbol": "SNDK",
                                "currency": "USD",
                                "instrumentType": "EQUITY",
                                "exchangeTimezoneName": "America/New_York",
                                "exchangeName": "NMS",
                            },
                            "timestamp": [stamp],
                            "indicators": {"quote": [{"close": [close], "volume": [volume]}]},
                        }
                    ]
                }
            }

        class Source:
            def __init__(self, results):
                self.results = iter(results)
                self.urls = []

            def get(self, url, sec):
                self.urls.append(url)
                result = next(self.results)
                return json.dumps(result).encode(), result

        primary = "https://query1.finance.yahoo.com/v8/finance/chart/SNDK"
        empty = document(None, None)
        chart = empty["chart"]["result"][0]
        del chart["timestamp"]
        chart["indicators"]["quote"] = [{}]
        source = Source([empty] * 4)
        raw, result, selected = capture(source, primary, "SNDK", "2026-12-02")
        self.assertEqual(json.loads(raw), empty)
        self.assertEqual(len(source.urls), 4)
        self.assertEqual(mark(result, "SNDK", "Nasdaq", "2026-12-02", "2026-12-02"), (None, "same-session-price-unavailable"))

        source = Source([document(None, None), document(90.07, 117635300)])
        raw, result, selected = capture(source, primary, "SNDK", "2026-12-02")
        self.assertTrue(selected.startswith("https://query2.finance.yahoo.com/"))
        self.assertEqual(len(source.urls), 2)
        self.assertEqual(json.loads(raw), result)
        self.assertEqual(mark(result, "SNDK", "Nasdaq", "2026-12-02", "2026-12-02"), (90.07, None))

        ranged = primary + "?period1=1784851200&period2=1796342400&interval=1d&events=div%2Csplits"
        source = Source([empty, empty, document(90.07, 117635300)])
        raw, result, selected = capture(source, ranged, "SNDK", "2026-12-02")
        query = parse_qs(urlsplit(selected).query)
        self.assertEqual(query, dict(period1=["1784246400"], period2=["1796342400"], interval=["1d"], events=["div,splits"]))
        self.assertEqual(json.loads(raw), result)

        source = Source([document(None, None)] * 4)
        raw, result, selected = capture(source, primary, "SNDK", "2026-12-02")
        self.assertEqual(len(source.urls), 4)
        self.assertEqual(mark(result, "SNDK", "Nasdaq", "2026-12-02", "2026-12-02")[1], "same-session-price-unavailable")

    def test_share_units_require_both_eps_periods_and_matching_split_event(self):
        verify = SHARE_BASIS["share_unit_evidence"]
        filing = {"accession": "a", "filed": "2026-11-01"}
        periods = {term: {"start": year + "-07-01", "end": year + "-09-30"} for term, year in (("current", "2026"), ("prior", "2025"))}

        def fact(term, value):
            return {**periods[term], "accn": "a", "filed": filing["filed"], "val": value}

        shares = {"current": 700, "prior": 720}
        tree = {
            "EarningsPerShareDiluted": {"units": {"USD/shares": [fact("current", 3), fact("prior", 2)]}},
            "NetIncomeLoss": {"units": {"USD": [fact("current", 2100000000), fact("prior", 1440000000)]}},
        }
        self.assertEqual(verify(tree, filing, periods, shares)["scale"], 1000000)
        tree["NetIncomeLossAvailableToCommonStockholdersDiluted"] = {"units": {"USD": [fact("current", 1), fact("current", 2)]}}
        self.assertIsNone(verify(tree, filing, periods, shares))
        del tree["NetIncomeLossAvailableToCommonStockholdersDiluted"]
        tree["NetIncomeLoss"]["units"]["USD"][1]["filed"] = "2026-12-31"
        self.assertIsNone(verify(tree, filing, periods, shares))

        def stamp(day):
            return int(datetime.fromisoformat(day + "T17:00:00+00:00").timestamp())

        mark = SHARE_BASIS["price_mark"]
        chart = {
            "meta": {
                "symbol": "X",
                "currency": "USD",
                "instrumentType": "EQUITY",
                "exchangeTimezoneName": "America/New_York",
                "exchangeName": "NMS",
            },
            "timestamp": [stamp("2026-09-30"), stamp("2026-12-02")],
            "indicators": {"quote": [{"close": [50, 60], "volume": [10, 20]}]},
            "events": {"splits": {"s": {"date": stamp("2026-11-20"), "numerator": 8, "denominator": 1}}},
        }
        args = ({"chart": {"result": [chart]}}, "X", "Nasdaq", "2026-12-02", "2026-09-30")
        self.assertIsNone(mark(*args)[0])
        self.assertIsNone(mark(*args, [{"effective": "2026-11-20", "newPerOld": 4}])[0])
        self.assertEqual(mark(*args, [{"effective": "2026-11-20", "newPerOld": 8}]), (60.0, None))

        prior_filing = {"accession": "original", "filed": "2026-10-30"}
        split = [{"effective": "2026-11-20", "newPerOld": 8}]
        prior = {
            "ticker": "X",
            "issuerId": "0000000001",
            "securityId": "Nasdaq:X",
            "filing": prior_filing,
            "comparablePeriods": {"current": {"end": "2026-09-30"}},
            "dilutedShareEvidence": {"splitEvidence": split},
            "priceUsdPerShare": 60,
        }
        lookup = SHARE_BASIS["previous_quote"]

        def previous(row=prior, issuer="0000000001", security="Nasdaq:X", f=prior_filing, events=split):
            return lookup(row, "X", issuer, security, f, "2026-09-30", events)

        self.assertEqual(previous(), 60)
        self.assertIsNone(previous(issuer="0000000002"))
        self.assertIsNone(previous(security="NYSE:X"))
        self.assertIsNone(previous(f={"accession": "different"}))
        self.assertIsNone(previous(events=[]))

        incomplete = {"chart": {"result": [{**chart, "indicators": {"quote": [{"close": [50, None], "volume": [10, None]}]}}]}}
        missing = (incomplete, "X", "Nasdaq", "2026-12-02", "2026-09-30", split)
        self.assertEqual(mark(*missing)[1], "same-session-price-unavailable")
        self.assertEqual(mark(*missing, previous()), (60.0, None))

        contradictory = {"chart": {"result": [{**chart, "indicators": {"quote": [{"close": [50, 65], "volume": [10, None]}]}}]}}
        self.assertEqual(mark(contradictory, "X", "Nasdaq", "2026-12-02", "2026-09-30", split, previous())[1], "same-session-price-unavailable")

        matching = {"chart": {"result": [{**chart, "indicators": {"quote": [{"close": [50, 60.001], "volume": [10, None]}]}}]}}
        self.assertEqual(mark(matching, "X", "Nasdaq", "2026-12-02", "2026-09-30", split, previous()), (60.0, None))

        missing_split = {
            "chart": {"result": [{**chart, "events": {}, "indicators": {"quote": [{"close": [50, None], "volume": [10, None]}]}}]}
        }
        self.assertEqual(
            mark(missing_split, "X", "Nasdaq", "2026-12-02", "2026-09-30", split, previous())[1],
            "filed-share-basis-needs-reconciliation",
        )

        wrong_identity = {
            "chart": {
                "result": [
                    {
                        **chart,
                        "meta": {**chart["meta"], "symbol": "Y"},
                        "indicators": {"quote": [{"close": [50, None], "volume": [10, None]}]},
                    }
                ]
            }
        }
        self.assertEqual(
            mark(wrong_identity, "X", "Nasdaq", "2026-12-02", "2026-09-30", split, previous())[1],
            "daily-price-or-exchange-identity-conflict",
        )

    def test_previous_quote_inputs_must_match_published_snapshot_digest(self):
        load = UNIVERSE_OPERATING["previous_inputs"]
        data = json.dumps(
            {"schemaVersion": 1, "formation": "2026-12-02", "cutoffUtc": "2026-12-02T21:00:00+00:00", "companies": []}
        ).encode()
        with TemporaryDirectory() as directory:
            inputs = Path(directory) / "inputs.json.gz"
            snapshot = Path(directory) / "snapshot.json"
            inputs.write_bytes(gzip.compress(data))
            snapshot.write_text(
                json.dumps(
                    {
                        "operating": {
                            "inputSha256": hashlib.sha256(data).hexdigest(),
                            "valued": [],
                            "formationSession": "2026-12-02",
                            "cutoffUtc": "2026-12-02T21:00:00+00:00",
                        }
                    }
                )
            )
            self.assertEqual(load(inputs, snapshot)["data"]["formation"], "2026-12-02")
            snapshot.write_text(json.dumps({"operating": {"inputSha256": "0" * 64}}))
            with self.assertRaises(ValueError):
                load(inputs, snapshot)


if __name__ == "__main__":
    unittest.main()
