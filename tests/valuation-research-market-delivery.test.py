import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest


DELIVERY = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/valuation-research-market-delivery.py"))


class MarketDeliveryReview(unittest.TestCase):
    def test_benchmark_checks_interim_cash_sessions_as_well_as_endpoints(self):
        sessions = ("2020-07-01", "2021-07-22", "2025-06-30", "2025-07-01")

        def track(*closes):
            return {"cashReinvestmentBenchmark": {"levels": [
                {"session": session, "close": close} for session, close in zip(sessions, closes)
            ]}}

        reference = track(1, 1.4, 2.1, 2.13)
        rescaled = track(100, 140, 210, 213)
        score = {"scheduledEntryAt": "2020-07-01T20:00:00Z", "forecastExitAt": "2025-06-30T20:00:00Z",
                 "portfolioExitAt": "2025-07-01T20:00:00Z", "strategies": {"portfolio": {"benchmarkGrowth": 2.13}}}
        reconciles = DELIVERY["benchmark_reconciles"]
        self.assertTrue(reconciles(rescaled, reference, score))
        self.assertFalse(reconciles(track(100, 147, 210, 213), reference, score))
        rescaled["cashReinvestmentBenchmark"]["levels"].append({"session": sessions[1], "close": 140})
        self.assertFalse(reconciles(rescaled, reference, score))
        self.assertFalse(reconciles(track(100, float("nan"), 210, 213), reference, score))

    def test_payment_date_requires_a_matching_beneficial_cash_credit(self):
        rows = {"A": {"securityId": "A", "fromExecution": {"actions": [
            {"type": "exit", "securityId": "A", "session": "2021-01-07",
             "cash": {"receivedDate": "2021-01-08", "dollarsPerOld": 131.5}}
        ]}}}
        unsupported = DELIVERY["settled_cash"](rows, set())
        self.assertEqual(len(unsupported), 1)
        with TemporaryDirectory() as folder:
            root = Path(folder)
            reference = root / "custodian.txt"
            reference.write_text("Fixture cash entry for A")
            record = {"file": reference.name, "sha256": DELIVERY["checksum"](reference.read_bytes())}
            claim = {"record": record, "securityId": "A", "creditedOn": "2021-01-08", "dollarsPerOldShare": "131.50",
                     "reference": "fixture entry", "reviewedBy": "fixture reviewer", "basis": "corporate-action-effective-date"}
            with self.assertRaisesRegex(ValueError, "beneficial shareholder credit"):
                DELIVERY["custody_records"](root, [claim])
            claim["basis"] = "beneficial-account-cash-available"
            self.assertEqual(DELIVERY["settled_cash"](rows, DELIVERY["custody_records"](root, [claim])), set())
            claim["creditedOn"] = "2021-01-07"
            with self.assertRaisesRegex(ValueError, "absent from its outcome evidence"):
                DELIVERY["settled_cash"](rows, DELIVERY["custody_records"](root, [claim]))

    def test_new_bounds_require_evidence_even_with_an_existing_source(self):
        original = {"securityId": "A", "documentedBounds": {"lowerNetGrowth": 0.0, "upperNetGrowth": 3.0,
                                                            "source": "registered merger agreement"}}
        replacement = json.loads(json.dumps(original))
        replacement["documentedBounds"]["upperNetGrowth"] = 2.0
        with TemporaryDirectory() as folder:
            self.assertEqual(DELIVERY["unsupported_bounds"](Path(folder), {"A": original}, {"A": original}, []), [])
            self.assertEqual(DELIVERY["unsupported_bounds"](Path(folder), {"A": replacement}, {"A": original}, []), ["A"])

    def test_a_positive_price_needs_a_regular_close_and_positive_volume(self):
        quote = {"session": "2020-07-01", "close": 25, "volume": 100,
                 "priceBasis": "official-regular-session-close", "source": "fixture"}
        rows = {"A": {"fromExecution": {"entry": quote}}}
        self.assertEqual(DELIVERY["quote_basis_issues"](rows), [])
        quote["priceBasis"] = "bid-ask-midpoint"
        self.assertEqual(DELIVERY["quote_basis_issues"](rows), ["A"])
        quote.update(priceBasis="official-regular-session-close", volume=0)
        self.assertEqual(DELIVERY["quote_basis_issues"](rows), ["A"])
