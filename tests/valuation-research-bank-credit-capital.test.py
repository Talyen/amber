from decimal import Decimal
import importlib.util
from pathlib import Path
import unittest


path = Path(__file__).resolve().parents[1] / "scripts" / "valuation-research-bank-credit-capital.py"
spec = importlib.util.spec_from_file_location("bank_credit_capital", path)
bank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bank)


class BankCreditAndCapitalTests(unittest.TestCase):
    def test_ytd_flows_reset_in_march_and_preserve_signed_recoveries(self):
        prior = {"REPDTE": "20231231", "NTLNLS": 12, "ELNATR": 20}
        current = {"REPDTE": "20240331", "NTLNLS": 3, "NTLNLSQ": 3, "ELNATR": 8}
        self.assertEqual(bank.quarter_credit(current, prior)["netChargeoffsFromReportedYtdUsdThousands"], 3)
        later = {"REPDTE": "20240630", "NTLNLS": 2, "NTLNLSQ": 1, "ELNATR": 7}
        self.assertEqual(bank.quarter_credit(later, current), {
            "netChargeoffsFromReportedYtdUsdThousands": -1,
            "fdicStandaloneQuarterNetChargeoffsUsdThousands": 1,
            "standaloneMinusYtdDifferenceUsdThousands": 2,
            "creditLossProvisionFromReportedYtdUsdThousands": -1,
        })
        self.assertIsNone(bank.quarter_credit(later, None))

    def test_cet1_sensitivity_requires_the_filed_regime_and_denominator(self):
        row = {"REPDTE": "20250331", "CBLRIND": 0, "RWAJ": 8000, "RBCT1C": 1200, "RBCT1CER": 15,
               "RBCT1": 1300, "RBC1RWAJ": 16.25, "LNLSGR": 6000}
        result = bank.capital(row)
        self.assertEqual(result["riskBasedSensitivity"][1]["remainingCet1RatioPct"], "12.7500")
        self.assertIsNone(bank.capital({**row, "CBLRIND": 1, "RWAJ": 0})["riskBasedSensitivity"])
        self.assertEqual(bank.capital({**row, "RBCT1CER": 14.95})["status"], "reported-ratio-does-not-close")
        legacy = bank.capital({**row, "REPDTE": "20140930", "RBCT1C": 0, "RBCT1CER": 0})
        self.assertEqual(legacy["regime"], "pre-basel-iii-tier-one")
        self.assertEqual(legacy["reportedRatioPct"], "16.25")
        self.assertIsNone(legacy["riskBasedSensitivity"])

    def test_original_provision_row_matches_both_anchors_in_the_same_column(self):
        table = [
            [(0, 1, "Net interest income"), (1, 2, "11,000"), (2, 3, "10,000")],
            [(0, 1, "Provision for credit losses"), (1, 2, "(777)"), (2, 3, "1,200")],
            [(0, 1, "Net interest income after provision for credit losses"), (1, 2, "11,778"), (2, 3, "8,800")],
        ]
        exact = bank.filed_provision([(7, table)], Decimal(10_000_000), Decimal(8_800_000), Decimal(1_200_000))
        self.assertEqual(exact["amountUsd"], 1_200_000)
        residual = bank.filed_provision([(7, table)], Decimal(11_000_000), Decimal(11_778_000), Decimal(-778_000))
        self.assertEqual(residual["amountUsd"], -777_000)
        self.assertIsNone(bank.filed_provision([(7, table)], Decimal(11_000_000), Decimal(8_800_000), Decimal(1_200_000)))

    def test_split_credit_provisions_retain_releases_and_exclude_the_printed_total(self):
        table = [
            [(0, 1, "Net interest income"), (1, 2, "416,503")],
            [(0, 1, "Provision for credit losses on loans HFI"), (1, 2, "14,667")],
            [(0, 1, "(Reversal of) provision for credit losses on unfunded commitments"), (1, 2, "(2,663)")],
            [(0, 1, "Net interest income after provisions for credit losses"), (1, 2, "404,499")],
        ]
        result = bank.filed_split_provision([(3, table)], 416_503_000, 404_499_000, 12_004_000)
        self.assertEqual([row["amountUsd"] for row in result["filedComponents"]], [14_667_000, -2_663_000])
        with_total = table[:3] + [[(0, 1, "Provision for credit losses"), (1, 2, "12,004")]] + table[3:]
        self.assertEqual(bank.filed_split_provision([(3, with_total)], 416_503_000, 404_499_000, 12_004_000), result)
        self.assertIsNone(bank.filed_split_provision([(3, table)], 416_503_000, 404_499_000, 14_667_000))

    def test_rounding_intersection_is_bounded_and_must_agree_across_rates(self):
        low, high = bank.implied_rwa([(Decimal(400), Decimal(5)), (Decimal(800), Decimal(10))])
        self.assertEqual((low, high), (Decimal(7995), Decimal(8005)))
        with self.assertRaisesRegex(ValueError, "conflicting risk-weighted assets"):
            bank.implied_rwa([(Decimal(400), Decimal(5)), (Decimal(900), Decimal(10))])


if __name__ == "__main__":
    unittest.main()
