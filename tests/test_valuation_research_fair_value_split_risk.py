import importlib.util
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location('risk', Path(__file__).parents[1] / 'scripts/valuation-research-fair-value-split-risk.py')
risk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(risk)


class SplitRiskScreenTest(unittest.TestCase):
    def test_fixed_denominator_includes_missing_and_overlapping_leads(self):
        roster = [
            {'issuerId': '1', 'securityId': 'a', 'ticker': 'A', 'marketCap': 80},
            {'issuerId': '2', 'securityId': 'b', 'ticker': 'B', 'marketCap': 15},
            {'issuerId': '3', 'securityId': 'c', 'ticker': 'C', 'marketCap': 5},
        ]
        positions = [
            {'issuerId': '1', 'securityId': 'a', 'ticker': 'A', 'terminalClassAndClose': True,
             'bothCloseLeads': True, 'closes': {'2025-06-30': '10'},
             'secPotentialCommonShareExit': False, 'publishedDealLead': False},
            {'issuerId': '2', 'securityId': 'b', 'ticker': 'B', 'terminalClassAndClose': True,
             'bothCloseLeads': False, 'closes': {'2025-06-30': '20'},
             'secPotentialCommonShareExit': False, 'publishedDealLead': False},
        ]
        result = risk.aggregate(roster, positions, {'A'}, {'1'})
        self.assertEqual(result['fullFrozenEligibleRoster']['issuers'], 3)
        self.assertAlmostEqual(result['missingHistoricalPosition']['formationMarketCapShare'], .05)
        self.assertAlmostEqual(result['bothSplitLeads']['formationMarketCapShare'], .8)
        self.assertEqual(result['classCloseAndNoSplitOrExitLeads']['issuers'], 0)
        self.assertEqual(result['terminalClassAndClosePlusNonconflictingCloseLeads']['issuers'], 1)
        positions[0]['issuerId'] = 'other'
        with self.assertRaisesRegex(ValueError, 'identity mismatch'):
            risk.aggregate(roster, positions, set(), set())

    def test_duplicate_roster_rejected(self):
        row = {'issuerId': '1', 'securityId': 'a', 'ticker': 'A', 'marketCap': 5}
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            risk.aggregate([row, row], [], set(), set())


if __name__ == '__main__':
    unittest.main()
