from _valuation_loader import load_script
import unittest

STUDY = load_script("valuation-bank-return-persistence.py")


class BankReturnPersistence(unittest.TestCase):
    def test_a_fading_spread_is_recovered_from_filed_balances(self):
        rows = {}
        for cik, spread in ((1, 0.08), (2, -0.06)):
            for year in range(2009, 2020):
                rate = 0.11 + spread * (0.5 if year == 2017 else 1)
                rows[cik, year] = {"assets": 20e9, "tangible": 1e9, "income": rate * 1e9}
        sample = STUDY["observations"](rows, [2012])
        self.assertEqual([row["cik"] for row in sample], [1, 2])
        self.assertAlmostEqual(STUDY["persistence"](sample), 0.5)
        self.assertAlmostEqual(STUDY["error"](sample, 0.5), 0)
        self.assertAlmostEqual(STUDY["error"](sample, 0), 0.035)

    def test_small_banks_and_incomplete_histories_are_left_out(self):
        complete = {(1, year): {"assets": 20e9, "tangible": 1e9, "income": 1e8} for year in range(2009, 2018)}
        small = {key: {**row, "assets": 5e9} for key, row in complete.items()}
        gap = {key: row for key, row in complete.items() if key[1] != 2016}
        self.assertEqual(len(STUDY["observations"](complete, [2012])), 1)
        self.assertEqual(STUDY["observations"](small, [2012]), [])
        self.assertEqual(STUDY["observations"](gap, [2012]), [])

    def test_a_smaller_bank_sample_excludes_the_upper_bound(self):
        rows = {(cik, year): {"assets": assets, "tangible": 1e8, "income": 1e7}
                for cik, assets in ((1, 5e9), (2, 10e9)) for year in range(2009, 2018)}
        self.assertEqual([row["cik"] for row in STUDY["observations"](rows, [2012], 2e9, 10e9)], [1])
        self.assertEqual([row["cik"] for row in STUDY["observations"](rows, [2012])], [2])


if __name__ == "__main__":
    unittest.main()
