from datetime import datetime, timezone
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from _valuation_loader import load_script
import socket
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/valuation-research-prospective-nasdaq-intake.py"
SCREEN = load_script(SCRIPT.name)["screen"]


class NasdaqIntake(unittest.TestCase):
    def test_socket_timeout_leaves_other_marks_available_and_later_retry_can_fill_it(self):
        day = "2020-11-30"
        decision = {"date": day, "closeAt": day + "T21:00:00Z"}
        chart_time = datetime(2020, 11, 30, tzinfo=timezone.utc).timestamp()

        def save(root, name, payload):
            raw = json.dumps(payload).encode()
            (root / name).write_bytes(raw)
            return sha256(raw).hexdigest()

        def response(ticker):
            return BytesIO(json.dumps({"status": {"rCode": 200}, "data": {
                "headers": {"date": "Trade Date", "price": "Nasdaq Closing Price"},
                "nocp": {"nocpTable": [{"date": "11/30/2020", "price": "$12.00"}],
                         "nocpChart": [{"x": chart_time, "y": "12.00",
                                        "z": {"details": ticker + " Close Price: $12.00"}}]},
            }}).encode())

        with TemporaryDirectory() as folder:
            root = Path(folder)
            cta_ledger = save(root, "cta-ledger.json", [])
            cta_receipt = save(root, "cta-intake.json", {
                "decision": decision, "minimumDailyNotionalUsd": 0, "quoteLedgerSha256": cta_ledger,
            })
            display_ledger = save(root, "nasdaq-ledger.json", [
                {"ticker": ticker, "size": "mid", "status": "display-close-and-liquidity-only",
                 "quote": {"reportedVolume": 1000}, "responseSha256": "display-evidence"}
                for ticker in ("AAA", "BBB")
            ])
            save(root, "nasdaq-intake.json", {
                "decision": decision, "ctaReceiptSha256": cta_receipt, "quoteLedgerSha256": display_ledger,
            })

            def first_request(request, **_):
                if "/AAA/" in request.full_url:
                    raise socket.timeout("timed out")
                return response("BBB")

            with patch.dict(SCREEN.__globals__, {"urlopen": first_request, "sleep": lambda _: None}):
                first = SCREEN(root, root / "first.json", "collect", "official")
                self.assertEqual(first["coverage"]["mid"], {
                    "official-response-missing": 1, "official-close-and-display-volume": 1,
                })

                def second_request(request, **_):
                    self.assertIn("/AAA/", request.full_url)
                    return response("AAA")

                with patch.dict(SCREEN.__globals__, {"urlopen": second_request}):
                    second = SCREEN(root, root / "second.json", "collect", "official")
                self.assertEqual(second["coverage"]["mid"], {"official-close-and-display-volume": 2})
                self.assertEqual(json.loads((root / "first.json").read_text())[1],
                                 json.loads((root / "second.json").read_text())[1])


    def test_fresh_attempt_reuses_complementary_receipts_and_withholds_conflicting_prices(self):
        day = "2020-11-30"
        decision = {"date": day, "closeAt": day + "T21:00:00Z"}
        chart_time = datetime(2020, 11, 30, tzinfo=timezone.utc).timestamp()

        def save(root, name, payload):
            raw = json.dumps(payload).encode()
            (root / name).write_bytes(raw)
            return sha256(raw).hexdigest()

        def attempt(root, name, marks):
            work = root / name
            work.mkdir()
            cta_ledger = save(work, "cta-ledger.json", [])
            cta_receipt = save(work, "cta-intake.json", {
                "decision": decision, "minimumDailyNotionalUsd": 0, "quoteLedgerSha256": cta_ledger,
            })
            display_ledger = save(work, "nasdaq-ledger.json", [
                {"ticker": ticker, "securityId": "ISIN:" + ticker, "size": "mid", "status": "display-close-and-liquidity-only",
                 "quote": {"reportedVolume": 1000}, "responseSha256": "display-evidence"}
                for ticker in ("AAA", "BBB", "CCC", "DDD")
            ])
            save(work, "nasdaq-intake.json", {
                "decision": decision, "ctaReceiptSha256": cta_receipt, "quoteLedgerSha256": display_ledger,
            })
            archived = work / f"nasdaq-close-official-{day}"
            archived.mkdir()
            for ticker, price in marks.items():
                save(archived, ticker + ".json", {"status": {"rCode": 200}, "data": {
                    "headers": {"date": "Trade Date", "price": "Nasdaq Closing Price"},
                    "nocp": {"nocpTable": [{"date": "11/30/2020", "price": "$" + price}],
                             "nocpChart": [{"x": chart_time, "y": price,
                                            "z": {"details": ticker + " Close Price: $" + price}}]},
                }})
                (archived / f"{ticker}.observed").write_text("2020-11-30T22:00:00+00:00\n")
            if marks:
                receipt = SCREEN(work, work / "nasdaq-official-ledger.json", "replay", "official")
                save(work, "nasdaq-official-intake.json", receipt)
            return work

        with TemporaryDirectory() as folder:
            root = Path(folder)
            attempt(root, "attempt-A", {"AAA": "12.00", "CCC": "13.00", "DDD": "11.00"})
            attempt(root, "attempt-B", {"BBB": "14.00", "CCC": "15.00"})
            corrupted = root / "attempt-A" / f"nasdaq-close-official-{day}" / "DDD.json"
            corrupted.write_bytes(b"{}")
            fresh = attempt(root, "attempt-C", {})

            def only_missing(request, **_):
                self.assertIn("/DDD/", request.full_url)
                raise socket.timeout("provider timed out")

            with patch.dict(SCREEN.__globals__, {"urlopen": only_missing, "sleep": lambda _: None}):
                receipt = SCREEN(fresh, fresh / "retained.json", "collect", "official", root)
            self.assertEqual(receipt["retainedResponses"], 2)
            self.assertEqual(len(receipt["retainedSourceReceiptSha256"]), 2)
            self.assertEqual(receipt["coverage"]["mid"], {
                "conflicting-retained-nasdaq-marks": 1,
                "official-close-and-display-volume": 2,
                "official-response-missing": 1,
            })
            replay = SCREEN(fresh, fresh / "replayed.json", "replay", "official")
            self.assertEqual(receipt, replay)
            self.assertEqual((fresh / "retained.json").read_bytes(), (fresh / "replayed.json").read_bytes())


if __name__ == "__main__":
    unittest.main()
