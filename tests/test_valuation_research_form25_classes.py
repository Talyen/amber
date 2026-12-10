from pathlib import Path
import runpy
import unittest


CLASSIFY = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "scripts/valuation-research-form25-classes.py"))["classify"]


class Form25Classes(unittest.TestCase):
    def classify(self, title, issuer="0000012345"):
        body = (f"<XML><notificationOfRemoval><issuer><cik>{issuer}</cik></issuer>"
                f"<descriptionClassSecurity>{title}</descriptionClassSecurity>"
                "</notificationOfRemoval></XML>").encode()
        return CLASSIFY(body, "0000012345")["class"]

    def test_only_explicit_non_common_titles_are_cleared(self):
        self.assertEqual(self.classify("3.65% Senior Notes due 2025"), "debt")
        self.assertEqual(self.classify("Series B Preferred Stock"), "preferred-equity")
        self.assertEqual(self.classify("Class A common stock and senior notes"), "common-equity")
        self.assertEqual(self.classify("Ordinary Shares of EUR 0.10 each"), "common-equity")
        self.assertEqual(self.classify("American Depositary Shares"), "unresolved-class")
        self.assertEqual(CLASSIFY(b"<html>Form 25</html>", "0000012345")["class"], "unresolved-class")
        self.assertEqual(self.classify("Senior Notes", issuer="0000099999"), "unresolved-issuer")


if __name__ == "__main__":
    unittest.main()
