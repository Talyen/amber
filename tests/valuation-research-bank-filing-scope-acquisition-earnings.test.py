import runpy
import unittest


EARNINGS = runpy.run_path("scripts/valuation-research-bank-filing-scope-acquisition-earnings.py")


class FilingScopeAcquisitionEarningsTests(unittest.TestCase):
    def test_combined_income_uses_printed_periods_and_original_units(self):
        header = "For the years ended"
        narrative = "The amounts assume consolidation from January 1, 2017"
        table = [
            [(0, 1, "(in thousands)"), (1, 3, header)],
            [(1, 2, "2018"), (2, 3, "2017")],
            [(0, 1, "Net income"), (1, 2, "181,433"), (2, 3, "139,129")],
        ]
        columns = [{"heading": str(year), "start": f"{year}-01-01", "end": f"{year}-12-31",
                    "basis": EARNINGS["PRO_FORMA"]} for year in (2018, 2017)]
        spec = {"table": 1, "header": header, "anchor": narrative, "columns": columns,
                "assumedClosing": "2017-01-01", "fields": {"netIncome": "Net income"}}
        filing = {"filingPeriod": "2018-12-31"}
        extract = EARNINGS["income_columns"]

        observations = extract([table], narrative, spec, {}, filing, set())

        self.assertEqual([item["measuresUsd"]["netIncome"] for item in observations], [181_433_000, 139_129_000])
        self.assertEqual(observations[0]["assumedClosing"], "2017-01-01")
        with self.assertRaisesRegex(ValueError, "outside the original filing window"):
            extract([table], narrative, spec, {}, {"filingPeriod": "2018-06-30"}, set())
        columns[0]["heading"] = "2017"
        with self.assertRaisesRegex(ValueError, "printed column year"):
            extract([table], narrative, spec, {}, filing, set())

    def test_narrative_preserves_reported_precision(self):
        anchor = r"acquisition expenses of \$(?P<value>[\d,.]+)(?: (?P<unit>million|thousand))?"
        read = EARNINGS["original_evidence"]
        rounded = read("acquisition expenses of $18.7 million in 2022", {"anchor": anchor}, "amountUsd")
        exact = read("acquisition expenses of $3,976,000 in professional fees", {"anchor": anchor}, "amountUsd")

        self.assertEqual((rounded["amountUsd"], rounded["reportedPrecisionUsd"]), (18_700_000, 100_000))
        self.assertEqual((exact["amountUsd"], exact["reportedPrecisionUsd"]), (3_976_000, 1))


if __name__ == "__main__":
    unittest.main()
