import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from valuation_research_share_cover import verify_share_cover

ISSUER = "0000000001"

def instance(securities):
    contexts = ''.join(f'<context id="c{i}"><entity><identifier>{ISSUER}</identifier></entity></context>' for i in range(len(securities)))
    fields = ''.join(f'<Security12bTitle contextRef="c{i}">{title}</Security12bTitle>'
                     f'<TradingSymbol contextRef="c{i}">{ticker}</TradingSymbol>'
                     f'<SecurityExchangeName contextRef="c{i}">{venue}</SecurityExchangeName>'
                     for i, (title, ticker, venue) in enumerate(securities))
    return (f'<xbrl><EntityCentralIndexKey>{ISSUER}</EntityCentralIndexKey><DocumentPeriodEndDate>2023-07-01</DocumentPeriodEndDate>'
            f'{contexts}<context id="shares"><entity><identifier>{ISSUER}</identifier></entity><period><instant>2023-07-15</instant></period></context>'
            '<unit id="s"><measure>shares</measure></unit>'
            '<EntityCommonStockSharesOutstanding contextRef="shares" unitRef="s">100</EntityCommonStockSharesOutstanding>'
            f'{fields}</xbrl>').encode()

class CoverTest(unittest.TestCase):
    def status(self, securities, **kwargs):
        return verify_share_cover(instance(securities), ISSUER, "2023-07-01", "2023-08-03", "EXM", "NYSE", exact_date=True, **kwargs)[0]

    def test_common_plus_explicit_debt_is_opt_in(self):
        rows = [("Common stock, par value $0.01", "EXM", "NYSE"), ("3.5% senior notes due 2028", "EXM28", "NYSE")]
        self.assertEqual(self.status(rows), "cover-needs-review")
        self.assertEqual(self.status(rows, allow_ancillary_debt=True), "verified-single-class-cover")
        rows[1] = ("5.5% Senior Notes due March 2070", "EXM70", "NYSE")
        self.assertEqual(self.status(rows, allow_ancillary_debt=True), "verified-single-class-cover")
        rows[1] = ("5.5% Senior Notes due March 2070", "EXM70", "NASDAQ")
        self.assertEqual(self.status(rows, allow_ancillary_debt=True), "verified-single-class-cover")

    def test_other_equity_or_ambiguous_debt_stays_withheld(self):
        base = [("Common stock, par value $0.01", "EXM", "NYSE")]
        for extra in [("Common stock, Class B", "EXMB", "NYSE"), ("Convertible notes due 2028", "EXM28", "NYSE"),
                      ("Preferred stock", "EXMP", "NYSE"), ("Equity-linked notes due 2028", "EXML", "NYSE"),
                      ("Other security", "EXMX", "NYSE")]:
            with self.subTest(extra=extra):
                self.assertEqual(self.status(base + [extra], allow_ancillary_debt=True), "cover-needs-review")

    def test_ancillary_preferred_is_explicitly_opted_in(self):
        base = [("Common stock", "EXM", "NYSE")]
        preferred = ("Depositary shares each representing preferred stock", "EXMP", "NYSE")
        self.assertEqual(self.status(base + [preferred], allow_ancillary_debt=True), "cover-needs-review")
        self.assertEqual(self.status(base + [preferred], allow_ancillary_debt=True, allow_preferred=True),
                         "verified-single-class-cover")
        for title in ("Preferred stock and common stock warrants", "Preferred stock and corporate units"):
            self.assertEqual(self.status(base + [(title, "EXMX", "NYSE")], allow_ancillary_debt=True,
                                         allow_preferred=True), "cover-needs-review")

    def test_depositary_receipts_are_not_treated_as_direct_common_shares(self):
        receipts = [("American Depositary Shares, each representing two ordinary shares", "EXM", "NYSE")]
        self.assertEqual(self.status(receipts, allow_ancillary_debt=True, require_direct_shares=True), "cover-needs-review")
        ordinary = [("Ordinary shares, 0.59 euro par value", "EXM", "NYSE")]
        self.assertEqual(self.status(ordinary, allow_ancillary_debt=True, require_direct_shares=True), "verified-single-class-cover")

    def test_common_symbol_and_exchange_must_match(self):
        self.assertEqual(self.status([("Common stock", "OTHER", "NYSE"), ("5% notes", "EXM28", "NYSE")],
                                     allow_ancillary_debt=True), "cover-needs-review")
        self.assertEqual(self.status([("Common stock", "EXM", "NASDAQ"), ("5% notes", "EXM28", "NYSE")],
                                     allow_ancillary_debt=True), "cover-needs-review")

if __name__ == "__main__":
    unittest.main()
