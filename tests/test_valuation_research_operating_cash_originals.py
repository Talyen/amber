from _valuation_loader import load_script
import unittest


CASH = load_script("valuation-research-operating-cash-originals.py")


def row(label, current, comparative="1"):
    return [(0, 1, label), (1, 3, current), (4, 6, comparative)]


def filing_rows(acquisition):
    data = [
        [(0, 1, "In millions")],
        [(0, 1, "Years ended December 31"), (1, 3, "2020"), (4, 6, "2019")],
        row("Net income", "100"),
        row("Depreciation and amortization", "30"),
        [(0, 1, "Changes in operating assets and liabilities:")],
        row("Trade receivables", "(5)"),
        row("Inventories", "(7)"),
        row("Accounts payable", "12"),
        row("Income taxes payable", "2"),
        row("Net cash provided by operating activities", "132"),
        row("Capital expenditures", "(20)"),
        row("Proceeds from divestitures", "3"),
    ]
    if acquisition is not None:
        data.append(row("Acquisition, net of cash acquired", acquisition))
    data.extend([row("Cash Used for Investing", "(25)" if acquisition == "(8)" else "(17)"),
                 row("Net cash used in financing activities", "(13)")])
    return data


class OriginalOperatingCashTests(unittest.TestCase):
    def test_direct_operating_and_acquisition_cash_reconcile_separately(self):
        context = {"operatingCashFlow": 132, "capex": 20, "periodEnd": "2020-12-31"}
        review = CASH["cash_statement"]([filing_rows("(8)")], context, {})

        self.assertEqual(review["status"], "reconciled-original-operating-cash")
        self.assertTrue(review["workingCapitalComponentsComplete"])
        self.assertEqual(review["identifiedWorkingCapitalCashEffectUsd"], 0)
        self.assertEqual(review["acquisitionCashPaidUsd"], 8_000_000)
        self.assertEqual(review["saleCashProceedsUsd"], 3_000_000)
        self.assertTrue(review["ordinaryCapexMatchesFrozen"])

        omitted = CASH["cash_statement"]([filing_rows(None)], context, {})
        explicit = CASH["cash_statement"]([filing_rows("\u2014")], context, {})
        self.assertIsNone(omitted["acquisitionCashPaidUsd"])
        self.assertEqual(explicit["acquisitionCashPaidUsd"], 0)

    def test_recovered_layout_reconciles_financing_first_and_removes_only_proven_subtotals(self):
        context = {"operatingCashFlow": 132, "capex": 20, "periodEnd": "2020-12-31"}
        table = filing_rows("(8)")
        table.insert(4, row("Amortization", "1"))
        table[3] = row("Depreciation", "29")
        table.insert(5, row("Total adjustments", "30"))
        table[-1] = row("Net cash (used in) provided by financing activities", "(13)")
        table.insert(12, table.pop())
        recovered = CASH["cash_statement"]([table], context, {}, recover_layout=True)
        self.assertEqual(recovered["status"], "reconciled-original-operating-cash")
        self.assertEqual(CASH["cash_statement"]([table], context, {})["status"], "no-reconciled-original-cash-statement")
        self.assertEqual(recovered["acquisitionCashPaidUsd"], 8_000_000)
        self.assertTrue(recovered["layoutRecovery"]["financingBeforeInvesting"])
        subtotal, = recovered["layoutRecovery"]["printedAdjustmentSubtotals"]
        self.assertEqual(subtotal["amountUsd"], 30_000_000)
        self.assertEqual(subtotal["componentRows"], [4, 5])

        table[5] = row("Total adjustments", "31")
        broken = CASH["cash_statement"]([table], context, {}, recover_layout=True)
        self.assertEqual(broken["status"], "no-reconciled-original-cash-statement")

    def test_recovered_fiscal_header_does_not_infer_an_annual_date_from_a_short_period(self):
        context = {"operatingCashFlow": 132, "capex": 20, "periodEnd": "2021-01-02"}
        table = filing_rows("(8)")
        table[1] = [(1, 3, "364 Days Ended January 2, 2021"), (4, 6, "364 Days Ended January 4, 2020")]
        recovered = CASH["cash_statement"]([table], context, {}, recover_layout=True)
        self.assertEqual(recovered["layoutRecovery"]["fiscalDateHeader"], "364 Days Ended January 2, 2021")
        table[1] = [(1, 3, "90 Days Ended January 2, 2021"), (4, 6, "364 Days Ended January 4, 2020")]
        self.assertEqual(CASH["cash_statement"]([table], context, {}, recover_layout=True)["status"],
                         "no-reconciled-original-cash-statement")

    def test_restaurant_purchases_are_separate_from_mixed_disposition_proceeds(self):
        table = filing_rows("(8)")
        table[11] = row("Sales of restaurant businesses and property", "3")
        table[12] = row("Purchases of restaurant businesses", "(8)")
        context = {"operatingCashFlow": 132, "capex": 20, "periodEnd": "2020-12-31"}
        audit = CASH["cash_statement"]([table], context, {}, recover_layout=True)
        self.assertEqual(audit["acquisitionCashPaidUsd"], 8_000_000)
        self.assertEqual(audit["mixedBusinessAndPropertyProceedsUsd"], 3_000_000)
        self.assertIsNone(audit["saleCashProceedsUsd"])
        self.assertTrue(audit["investingCashSubtotalReconciled"])

    def test_an_aggregate_note_retains_tax_and_unclassified_currency_separately(self):
        note = [
            [(0, 1, "Summary of Cash Flow Effects of Operating Working Capital"), (1, 6, "Year Ended December 31")],
            [(1, 3, "2020"), (4, 6, "2019")],
            row("Accounts receivable", "95"),
            row("Inventories", "(96)"),
            row("Trade accounts payable", "239"),
            row("Accrued expenses", "132"),
            row("Accrued income taxes", "42"),
            row("Derivatives", "(9)"),
            row("Currency and other", "(40)"),
            row("Total", "363"),
        ]
        result = CASH["note_components"]([note], {"periodEnd": "2020-12-31"}, 363_000_000)
        roles = {line["label"]: line["role"] for line in result["rows"]}

        self.assertEqual(roles["Accrued income taxes"], "separate-tax-financing-or-long-term-line")
        self.assertEqual(roles["Derivatives"], "separate-tax-financing-or-long-term-line")
        self.assertEqual(roles["Currency and other"], "unclassified-note-row")
        self.assertIsNone(CASH["note_components"]([note], {"periodEnd": "2020-12-31"}, 330_000_000))

    def test_precise_filing_acceptance_is_checked_against_the_cutoff(self):
        selected = {"accession": "frozen", "acceptedAt": "2020-06-30T19:59:00Z",
                    "firstDecisionAt": "2020-06-30T19:59:15Z"}
        verify = CASH["ARCHIVE"]["verify_acceptance"]
        verify(selected, "2020-06-30T19:58:40Z")
        with self.assertRaisesRegex(ValueError, "follows the historical formation cutoff"):
            verify(selected, "2020-06-30T19:59:20Z")


if __name__ == "__main__":
    unittest.main()
