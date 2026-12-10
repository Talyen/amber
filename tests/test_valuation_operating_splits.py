from pathlib import Path
import runpy
import unittest


SHARES_AFTER_SPLITS = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "scripts/valuation-universe-operating.py"))["shares_after_splits"]


class OperatingSplits(unittest.TestCase):
    def test_an_already_normalized_depositary_split_is_not_applied_twice(self):
        event = {"effective": "2026-11-16", "newPerOld": 4, "newOrdinaryPerListedShare": 1}
        ratio = {"effective": "2026-11-16", "newOrdinaryPerListedShare": 1}
        filing = {"filed": "2026-11-10"}
        self.assertEqual(SHARES_AFTER_SPLITS(filing, {"current": 732, "prior": 728}, [event], ratio)["current"], 732)
        self.assertEqual(SHARES_AFTER_SPLITS(filing, {"current": 183, "prior": 182}, [event], None)["current"], 732)
        self.assertIsNone(SHARES_AFTER_SPLITS({"filed": "2026-11-20"}, {"current": 732, "prior": 728}, [event], None))


if __name__ == "__main__":
    unittest.main()
