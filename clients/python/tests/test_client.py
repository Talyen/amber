import io
import json
import unittest
from unittest.mock import patch

from amber_finance import AmberClient


class _FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class AmberClientTest(unittest.TestCase):
    def test_get_company_builds_expected_url_and_parses_json(self):
        client = AmberClient(base_url="https://amberstocks.com")
        captured = {}

        def fake_urlopen(req, timeout=None):
            captured["url"] = req.full_url
            captured["accept"] = req.headers.get("Accept")
            return _FakeResponse(json.dumps({"ticker": "NVDA"}).encode("utf-8"))

        with patch("amber_finance.urlopen", side_effect=fake_urlopen):
            res = client.get_company("nvda")

        self.assertEqual(res["ticker"], "NVDA")
        self.assertEqual(captured["url"], "https://amberstocks.com/api/v1/t/NVDA")
        self.assertEqual(captured["accept"], "application/json")

    def test_get_company_field_mode_returns_scalar_text(self):
        client = AmberClient()
        captured = {}

        def fake_urlopen(req, timeout=None):
            captured["url"] = req.full_url
            return _FakeResponse(b"24.5\n")

        with patch("amber_finance.urlopen", side_effect=fake_urlopen):
            val = client.get_company("NVDA", format="csv", field="true_fcf_margin_pct")

        self.assertEqual(val.strip(), "24.5")
        self.assertIn("format=csv", captured["url"])
        self.assertIn("field=true_fcf_margin_pct", captured["url"])

    def test_screen_companies_maps_camel_case_params(self):
        client = AmberClient()
        captured = {}

        def fake_urlopen(req, timeout=None):
            captured["url"] = req.full_url
            return _FakeResponse(json.dumps({"companies": []}).encode("utf-8"))

        with patch("amber_finance.urlopen", side_effect=fake_urlopen):
            client.screen_companies(lens="cash-machines", min_true_fcf_margin=20, limit=5)

        self.assertIn("lens=cash-machines", captured["url"])
        self.assertIn("minTrueFcfMargin=20", captured["url"])
        self.assertIn("limit=5", captured["url"])

    def test_screen_companies_csv_returns_text(self):
        client = AmberClient()
        captured = {}

        def fake_urlopen(req, timeout=None):
            captured["url"] = req.full_url
            captured["accept"] = req.headers.get("Accept")
            return _FakeResponse(b"ticker,true_fcf_margin_pct\nNVDA,42.1\n")

        with patch("amber_finance.urlopen", side_effect=fake_urlopen):
            csv_text = client.screen_companies(lens="cash-machines", format="csv", limit=5)

        self.assertIn("NVDA,42.1", csv_text)
        self.assertIn("format=csv", captured["url"])
        self.assertEqual(captured["accept"], "text/csv")

    def test_get_lenses_lists_and_fetches_single_lens(self):
        client = AmberClient()
        urls = []

        def fake_urlopen(req, timeout=None):
            urls.append((req.full_url, req.headers.get("Accept")))
            if req.headers.get("Accept") == "text/markdown":
                return _FakeResponse(b"# Cash Machines\n")
            return _FakeResponse(json.dumps({"lenses": []}).encode("utf-8"))

        with patch("amber_finance.urlopen", side_effect=fake_urlopen):
            all_lenses = client.get_lenses()
            md = client.get_lenses("cash-machines", limit=10, format="markdown")

        self.assertEqual(all_lenses["lenses"], [])
        self.assertIn("Cash Machines", md)
        self.assertEqual(urls[0], ("https://amberstocks.com/api/v1/lenses", "application/json"))
        self.assertEqual(
            urls[1],
            ("https://amberstocks.com/api/v1/lenses/cash-machines?limit=10&format=markdown", "text/markdown"),
        )

    def test_get_sectors_fetches_benchmarks_with_ticker(self):
        client = AmberClient()
        captured = {}

        def fake_urlopen(req, timeout=None):
            captured["url"] = req.full_url
            captured["accept"] = req.headers.get("Accept")
            return _FakeResponse(json.dumps({"sector_slug": "semiconductors"}).encode("utf-8"))

        with patch("amber_finance.urlopen", side_effect=fake_urlopen):
            res = client.get_sectors("semiconductors", ticker="nvda")

        self.assertEqual(res["sector_slug"], "semiconductors")
        self.assertEqual(captured["url"], "https://amberstocks.com/api/v1/sectors/semiconductors?ticker=NVDA")
        self.assertEqual(captured["accept"], "application/json")


if __name__ == "__main__":
    unittest.main()
