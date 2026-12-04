from pathlib import Path
import runpy
import unittest

read_quarter = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/valuation-twd-quarter.py'))['twd_quarter']


def table(rows):
    return '<table>' + ''.join('<tr>' + ''.join('<td>' + s + '</td>' for s in row) + '</tr>' for row in rows) + '</table>'


class TaiwanQuarterTest(unittest.TestCase):
    def test_income_and_diluted_note_must_reconcile_in_both_quarters(self):
        header = [['Three Months Ended September 30', 'Nine Months Ended September 30'], ['2026', '2025'] * 2]
        statement = table(header + [['Amount', '%'] * 4,
                                    ['NET REVENUE (Notes 2 and 3)', '$150', '100', '$120', '100', '450', '100', '360', '100'],
                                    ['INCOME FROM OPERATIONS', '90', '60', '60', '50', '270', '60', '180', '50']])
        note = table(header + [['Net income available to common shareholders of the parent', '60', '40', '180', '120'],
                               ['Weighted average number of common shares used in the computation of diluted EPS (in thousands)',
                                '10', '8', '11', '9'], ['Diluted EPS (in dollars)', '6.00', '5.00', '16.36', '13.33']])
        body = '<p>CONSOLIDATED STATEMENTS OF COMPREHENSIVE INCOME (In Thousands of New Taiwan Dollars)</p>' + statement + note
        filing = {'accession': 'example', 'filed': '2026-11-13'}
        def read(doc):
            return read_quarter(filing, {'quarter.htm': doc.encode()}, '2026-12-02')
        result = read(body)
        self.assertEqual(result['periods']['current']['revenue'], 150000)
        self.assertEqual(result['periods']['prior']['operatingIncome'], 60000)
        self.assertEqual(result['shares']['current'], 10000)
        self.assertIsNone(read(body.replace('5.00', '4.90')))
        self.assertIsNone(read(body.replace('New Taiwan Dollars', 'US Dollars')))
        self.assertIsNone(read(body.replace('Three Months Ended', 'Six Months Ended')))
