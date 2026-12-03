import importlib.util
from collections import defaultdict
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-scope.py"
spec = importlib.util.spec_from_file_location("bank_scope", path)
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)


class BankScopeTests(unittest.TestCase):
    def test_surviving_charter_can_absorb_external_bank_on_reporting_day(self):
        active = {"ID": "active", "CERT": 12, "TRANSNUM": 5, "CHANGECODE": 810, "EFFDATE": "2025-06-30T00:00:00"}
        acquired = {**active, "ID": "acquired", "CERT": 81, "CHANGECODE": 223}
        membership = {"2025-03-31": {12}, "2025-06-30": {12}}
        records = defaultdict(list, {12: [active]})
        [event] = scope.summarize_transactions(membership, records, {5: [acquired, active]})
        self.assertEqual(event["classification"], "external-bank-combination")
        self.assertEqual(event["survivingUnchangedCertificates"], [12])

    def test_internal_merger_is_distinct_from_missing_certificate(self):
        active = {"ID": "active", "CERT": 12, "TRANSNUM": 5, "CHANGECODE": 810, "EFFDATE": "2025-06-30T00:00:00"}
        acquired = {**active, "ID": "acquired", "CERT": 81, "CHANGECODE": 223}
        membership = {"2025-03-31": {12, 81}, "2025-06-30": {12}}
        records = defaultdict(list, {12: [active], 81: [acquired]})
        [event] = scope.summarize_transactions(membership, records, {5: [acquired, active]})
        self.assertEqual(event["classification"], "combination-within-reported-charter-set")
        [event] = scope.summarize_transactions(membership, records, {5: [
            {key: value for key, value in acquired.items() if key != "CERT"}, active
        ]})
        self.assertEqual(event["classification"], "bank-reorganization-or-unresolved-counterparty")

    def test_period_end_issued_and_treasury_counts_close(self):
        lines = ["Shareholders' Equity", "Common stock, 120,750,123 shares issued at March 31, 2019",
                 "1,248", "Capital surplus", "10,004", "Treasury stock (shares at cost: 750,000 at March 31, 2019)",
                 "(510)", "Deferred compensation", "510", "Total shareholders’ equity", "11,252"]
        bridge = scope.SHARE_BASIS.fiscal_balance(lines, "2019-03-31", "FFIN", 120_750_123, 11_252_000)
        self.assertEqual(bridge["filedOutstandingShares"], 120_000_123)
        self.assertEqual(scope.SHARE_BASIS.rational(bridge["filedOutstandingShares"], 1, 2),
                         {"numerator": 120_000_123, "denominator": 2})
        with self.assertRaises(ValueError):
            scope.SHARE_BASIS.fiscal_balance(lines, "2018-03-31", "FFIN", 120_750_123, 11_252_000)


if __name__ == "__main__":
    unittest.main()
