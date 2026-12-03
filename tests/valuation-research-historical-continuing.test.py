import json
from pathlib import Path
import runpy
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/valuation-research-historical-continuing.py"
TRIAL = runpy.run_path(str(SCRIPT))


class HistoricalContinuing(unittest.TestCase):
    def test_history_requires_every_session_after_the_first_available_date(self):
        days = ["2020-07-01", "2020-07-02", "2020-07-06"]

        def raw(dates):
            return json.dumps({"status": {"rCode": 200}, "data": {
                "symbol": "XYZ", "totalRecords": len(dates), "tradesTable": {
                    "rows": [{"date": date, "close": "$10.00", "volume": "1,000"} for date in dates]}}}).encode()

        history = TRIAL["trading_history"](raw(["07/06/2020", "07/02/2020"]), "XYZ", days)
        self.assertEqual(sorted(history), days[1:])
        self.assertIsNone(TRIAL["trading_history"](raw(["07/06/2020", "07/01/2020"]), "XYZ", days))
        self.assertIsNone(TRIAL["trading_history"](raw(["07/02/2020"]), "XYZ", days))

    def test_no_cash_path_requires_original_issuer_and_independent_entry(self):
        dates = ["2020-07-01", "2025-06-30", "2025-07-01"]
        window = dict(zip(("first", "terminalMark", "last"), dates))
        row = {"ticker": "XYZ", "securityId": "fixture", "issuerId": "0000000001", "size": "small",
               "ctaEntry": True, "doltEntry": True, "cashLeads": [], "closes": {date: "10" for date in dates}}
        prices = {date: TRIAL["money"]("10") for date in dates[1:]}
        issuer = {"status": "issuer-confirms-no-cash", "source": "original-10k",
                  "potentialStockActionFilingCount": 0, "missingSubmissionsShards": 0}
        check = TRIAL["reconcile"]
        self.assertEqual(check(row, prices, {}, issuer, window, dates)["status"], "corroborated-no-cash-continuation")
        self.assertEqual(check(row, prices, {}, None, window, dates)["status"], "no-explicit-issuer-cash-policy")
        self.assertEqual(check({**row, "ctaEntry": False}, prices, {}, issuer, window, dates)["status"],
                         "entry-lacks-independent-price")
        self.assertEqual(check(row, prices, {}, {**issuer, "potentialStockActionFilingCount": 1}, window, dates)["status"],
                         "issuer-stock-action-review")
        self.assertEqual(check(row, prices, None, issuer, window, dates)["status"], "cash-inventories-differ-or-unavailable")


if __name__ == "__main__":
    unittest.main()
