"""Offline coverage for the public benchmark quote parsing helpers."""

from datetime import datetime, timezone
from decimal import Decimal
import json
from pathlib import Path
import runpy
import unittest

QUOTES = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-research-benchmark-quotes.py"))


class BenchmarkQuotesTest(unittest.TestCase):
    def test_quote_formats_and_pinned_chart_identity(self):
        timestamp = int(datetime(2026, 11, 30, 21, tzinfo=timezone.utc).timestamp())
        result = {
            "meta": {"symbol": "SPY", "currency": "USD", "exchangeName": "PCX",
                     "dataGranularity": "1d", "exchangeTimezoneName": "America/New_York"},
            "timestamp": [timestamp],
            "indicators": {"quote": [{"close": [601.25], "volume": [100]}]},
            "events": {"dividends": {"a": {"date": timestamp, "amount": 1.23}}},
        }
        raw = json.dumps({"chart": {"result": [result], "error": None}}).encode()
        self.assertEqual(QUOTES["series"](raw, {"ticker": "SPY", "exchange": "PCX"}),
                         ({"2026-11-30": Decimal("601.25")}, {"2026-11-30": Decimal("1.23")}))
        self.assertEqual(QUOTES["session"]("11/30/2026"), "2026-11-30")
        self.assertEqual(QUOTES["usd"]("$1,234.50"), Decimal("1234.50"))
        result["meta"]["symbol"] = "WRONG"
        raw = json.dumps({"chart": {"result": [result], "error": None}}).encode()
        with self.assertRaises(ValueError):
            QUOTES["series"](raw, {"ticker": "SPY", "exchange": "PCX"})


if __name__ == "__main__":
    unittest.main()
