from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock
from urllib.error import HTTPError

MODULE = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-operating-calculations.py"))


class CalculationTransport(unittest.TestCase):
    def test_optional_documents_distinguish_unavailable_from_missing(self):
        fetch = MODULE["fetch_calculation_xml"]
        source = Mock()
        url = "https://www.sec.gov/Archives/edgar/data/1/test_cal.xml"
        for status, expected in [(504, "http-504"), (429, "http-429"), (404, "filing-document-missing")]:
            with self.subTest(status=status):
                source.get_bytes.side_effect = HTTPError(url, status, "upstream response", {}, None)
                self.assertEqual(fetch(source, url), (None, expected))
        source.get_bytes.side_effect = TimeoutError()
        self.assertEqual(fetch(source, url), (None, "TimeoutError"))
        source.get_bytes.side_effect = HTTPError(url, 403, "forbidden", {}, None)
        with self.assertRaises(HTTPError):
            fetch(source, url)
        source.get_bytes.side_effect = None
        source.get_bytes.return_value = b"filing"
        self.assertEqual(fetch(source, url), (b"filing", None))
