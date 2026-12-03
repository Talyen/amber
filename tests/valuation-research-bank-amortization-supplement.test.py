import runpy
import unittest


SUPPLEMENT = runpy.run_path("scripts/valuation-research-bank-amortization-supplement.py")


class BankAmortizationSupplementTests(unittest.TestCase):
    def test_core_deposit_policy_excludes_mortgage_servicing(self):
        policy = (b"Other intangible assets consist of core deposit intangible assets arising from business "
                  b"combinations and are amortized using an accelerated method over their estimated useful lives.")
        separate = b"<p>Mortgage servicing rights are reported as a source of noninterest income.</p>"
        combined = b"<p>Amortization of intangible assets includes mortgage servicing rights.</p>"
        read = SUPPLEMENT["core_deposit_note"]

        self.assertEqual(read(b"<p>" + policy + b"</p>" + separate)["excerpt"], policy.decode())
        self.assertIsNone(read(b"<p>" + policy + b"</p>" + combined))


if __name__ == "__main__":
    unittest.main()
