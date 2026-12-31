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

    def test_calculation_capture_follows_schema_for_external_and_embedded(self):
        ns = 'xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:link="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink"'
        instance = lambda name: f'<xbrl {ns}><link:schemaRef xlink:href="{name}"/></xbrl>'.encode()
        schema = lambda body: f'<xsd:schema {ns}><xsd:annotation><xsd:appinfo>{body}</xsd:appinfo></xsd:annotation></xsd:schema>'.encode()
        ref = lambda name: f'<link:linkbaseRef xlink:href="{name}" xlink:role="http://www.xbrl.org/2003/role/calculationLinkbaseRef"/>'
        base = "https://www.sec.gov/Archives/edgar/data/1/000001/"
        lookup = MODULE["linked_calculation"]
        links = f"<link:linkbase {ns}><link:calculationLink/></link:linkbase>"
        files = {base + "issuer.xsd": schema(ref("issuer_cal.xml")), base + "issuer_cal.xml": links.encode()}
        self.assertEqual(lookup(instance("issuer.xsd"), base, files.get), (base + "issuer_cal.xml", links.encode()))
        files[base + "issuer.xsd"] = schema(links)
        self.assertEqual(lookup(instance("issuer.xsd"), base, files.get), (base + "issuer.xsd", schema(links)))
        for body in (ref("one.xml") + ref("two.xml"), links + ref("issuer_cal.xml"), ref("../other.xml"), ""):
            files[base + "issuer.xsd"] = schema(body)
            self.assertIsNone(lookup(instance("issuer.xsd"), base, files.get))
        self.assertIsNone(lookup(instance("../other.xsd"), base, lambda _: 1 / 0))
