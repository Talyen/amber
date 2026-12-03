import runpy
import unittest


ACQUISITIONS = runpy.run_path("scripts/valuation-research-bank-filing-scope-acquisitions.py")
ALLOCATE = ACQUISITIONS["purchase_version"]


class FilingScopeAcquisitionTests(unittest.TestCase):
    def test_purchase_reconciles_assets_including_goodwill_and_booked_equity(self):
        rows = [
            [(1, 3, "Acquired Bank"), (4, 6, "Earlier acquisition")],
            [(0, 1, "Stock consideration"), (1, 2, "38,300"), (4, 5, "400")],
            [(0, 1, "Cash paid"), (1, 2, "17,450"), (4, 5, "250")],
            [(0, 1, "Total consideration paid"), (1, 2, "55,750"), (4, 5, "650")],
            [(0, 1, "Total assets"), (1, 2, "566,245"), (4, 5, "2,350")],
            [(0, 1, "Total liabilities"), (1, 2, "510,495"), (4, 5, "1,700")],
            [(0, 1, "Goodwill"), (1, 2, "10,339"), (4, 5, "100")],
            [(0, 1, "Other intangible assets"), (1, 2, "6,192"), (4, 5, "25")],
        ]
        review = {"table": 1, "column": "Acquired Bank", "assetsIncludeGoodwill": True,
                  "fields": {name: [{}] for name in ("stock", "cash", "total", "assets", "liabilities", "goodwill", "intangible")}}
        result = ALLOCATE([rows], review)
        self.assertEqual(result["identifiedTangibleBookContributionUsd"], 21_769_000)
        self.assertEqual(result["netIdentifiableUsdThousands"], 45_411)
        rows[4][1] = (1, 2, "566,246")
        with self.assertRaisesRegex(ValueError, "does not reconcile"):
            ALLOCATE([rows], review)

    def test_recorded_book_effect_does_not_imply_exact_purchase_allocation(self):
        rows = [
            [(0, 1, "Issuance of common stock"), (1, 2, "1,394"), (2, 3, "21,642")],
            [(0, 1, "Goodwill"), (2, 3, "15,289")],
            [(0, 1, "Core deposit intangible"), (2, 3, "3,851")],
        ]
        review = {"table": 1, "fields": {"bookedEquity": [{"label": "Issuance of common stock", "valueIndex": -1}],
                                          "goodwill": [{}], "intangible": [{}]}}
        result = ALLOCATE([rows], review)
        self.assertEqual(result["identifiedTangibleBookContributionUsd"], 2_502_000)
        self.assertFalse(result["completePurchaseContribution"])

    def test_internal_branch_transfer_requires_continuous_consolidated_ownership(self):
        key = "issuer", 1
        events = {key: {"linkedCertificates": [20], "reportedCertificatesBefore": [10, 20],
                        "reportedCertificatesAfter": [10, 20]}}
        branch = {key: [{"uninum": 3, "before": {"CERT": 10}, "after": {"CERT": 20}}]}
        entry = {"expectedBranches": 1, "branchSellerCertificate": 10, "counterparty": "Branch",
                 "internalReorganization": True}
        verify = ACQUISITIONS["verify_branch_seller"]
        verify(entry, [key], events, branch)
        events[key]["reportedCertificatesBefore"] = [20]
        with self.assertRaisesRegex(ValueError, "common ownership"):
            verify(entry, [key], events, branch)

    def test_two_regulatory_records_can_confirm_one_continuing_charter_conversion(self):
        date = "2017-05-01"
        keys = [("issuer", 11), ("issuer", 12)]
        event = {"effective": date, "reportedCertificatesBefore": [20], "reportedCertificatesAfter": [20]}
        row = {"ORG_ROLE_CDE": "FI", "CHANGECODE": 820, "CERT": 20, "FRM_CERT": 20,
               "EFFDATE": date, "PROCDATE": "2017-05-04", "FRM_CHARTAGENT": "STATE",
               "CHARTAGENT": "OCC", "FRM_REGAGENT": "FED", "REGAGENT": "OCC"}
        events = dict.fromkeys(keys, event)
        followup = {number: [dict(row, TRANSNUM=number)] for _, number in keys}
        entry = {"regulatoryBasis": "continuing-charter-conversion", "legalClosing": date,
                 "continuingCertificate": 20, "internalReorganization": True}
        pins = {"remainingHistory": {"source": "FDIC"}}
        verify = ACQUISITIONS["regulatory_version"]

        result = verify(entry, keys, events, followup, "", pins)

        self.assertEqual(result["basis"], "filed-internal-reorganization")
        self.assertEqual([row["TRANSNUM"] for row in result["regulatoryObservations"]], [11, 12])
        self.assertIsNone(result["identifiedTangibleBookContributionUsd"])
        followup[12][0]["REGAGENT"] = "FED"
        with self.assertRaisesRegex(ValueError, "state-to-national conversion"):
            verify(entry, keys, events, followup, "", pins)


if __name__ == "__main__":
    unittest.main()
