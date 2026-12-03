import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-catalog.py"
spec = importlib.util.spec_from_file_location("bank_catalog", path)
catalog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(catalog)


class BankCatalogTests(unittest.TestCase):
    cik = "0000001234"
    access = "0000001234-20-000123"
    start = "2020-03-01"
    end = "2020-04-30"

    def response(self):
        return {
            "timed_out": False, "_shards": {"failed": 0},
            "query": {"from": 0, "query": {"bool": {
                "must": [], "must_not": [], "should": [],
                "filter": [{"terms": {"root_forms": ["8-K"]}}, {"terms": {"ciks": [self.cik]}},
                           {"term": {"sequence": {"value": 1}}},
                           {"range": {"file_date": {"gte": self.start, "lte": self.end}}}],
            }}},
            "hits": {"total": {"relation": "eq", "value": 1}, "hits": [
                {"_id": self.access + ":a2020-8ka.htm", "_source": {
                    "adsh": self.access, "form": "8-K/A", "ciks": [self.cik],
                    "file_date": "2020-04-15", "sequence": 1,
                }},
            ]},
        }

    def test_cover_both_archive_edges_when_maximum_date_differs(self):
        part = {"name": f"CIK{self.cik}-submissions-001.json", "filingTo": "2020-04-01"}
        _, _, start, end = catalog.boundary_query(self.cik, part, "2020-03-31", "2020-04-06")
        self.assertEqual((start, end), ("2020-02-15", "2020-05-21"))

    def test_primary_form_filter_includes_amendments_and_exact_original_accessions(self):
        data = self.response()
        records = catalog.index_rows(self.cik, self.start, self.end, data)
        summaries = [{"accessionNumber": [self.access], "filingDate": ["2020-04-15"], "form": ["8-K/A"]}]
        self.assertEqual(records, catalog.submission_rows(summaries, self.start, self.end))

    def test_reject_truncated_search_and_wrong_form_filter(self):
        response = self.response()
        response["hits"]["total"]["value"] = 2
        with self.assertRaisesRegex(ValueError, "Incomplete or mis-scoped"):
            catalog.index_rows(self.cik, self.start, self.end, response)
        response = self.response()
        response["query"]["query"]["bool"]["filter"].append({"terms": {"form": ["8-K/A"]}})
        with self.assertRaisesRegex(ValueError, "Incomplete or mis-scoped"):
            catalog.index_rows(self.cik, self.start, self.end, response)

    def test_keep_changed_original_and_current_notices(self):
        original = {"accession": self.access, "reportedEventDate": "2020-04-13", "source": "original"}
        updated = {**original, "source": "current"}
        present = {"accession": "0000001234-20-000124", "reportedEventDate": "2020-04-14"}
        outside = {"accession": "0000001234-20-000125", "reportedEventDate": self.start}
        row = {"secItem201Filings": [original]}
        result = catalog.compare_window(row, [updated, present, outside], [], self.start, self.end)
        self.assertEqual(result["changedCatalogNotices"], [{"original": original, "current": updated}])
        self.assertEqual(result["addedCatalogNotices"], [present])


if __name__ == "__main__":
    unittest.main()
