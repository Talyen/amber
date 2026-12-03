import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("foreign share and currency evidence preserves listed-share units and cutoff", () => {
  const script = String.raw`
import json, runpy
from datetime import datetime, timezone
m = runpy.run_path('scripts/valuation-foreign-basis.py')
ratio = m['cover_ratio']
cover = lambda title: ('<html>Trading Symbol(s) Name of exchange '+title+' Securities registered or to be registered pursuant to Section 12(g)</html>').encode()
assert ratio(cover('American Depositary Shares, each representing eight Ordinary Shares BABA New York Stock Exchange'), 'BABA', 'NYSE') == 8
assert ratio(cover('American Depositary Shares, each representing one Ordinary Share ARM The Nasdaq Stock Market LLC'), 'ARM', 'Nasdaq') == 1
assert ratio(cover('Ordinary shares ICLR Nasdaq Global Select Market'), 'ICLR', 'Nasdaq') == 1
assert ratio(cover('Ordinary shares OTHER New York Stock Exchange Notes due 2030 GSK New York Stock Exchange'), 'GSK', 'NYSE') is None
assert ratio(cover('American Depositary Shares BABA New York Stock Exchange'), 'BABA', 'NYSE') is None
direct_listing = cover('Ordinary Shares of $0.25 New York Stock Exchange') + b'The ordinary shares are traded on the NYSE. The corresponding trading symbol is AZN in each of the principal markets for trading in the shares.'
assert ratio(direct_listing, 'AZN', 'NYSE') == 1
assert ratio(direct_listing, 'OTHER', 'NYSE') is None
assert ratio(direct_listing.replace(b'ordinary shares are traded', b'notes are traded'), 'AZN', 'NYSE') is None
stamp = lambda value: int(datetime.fromisoformat(value).replace(tzinfo=timezone.utc).timestamp())
doc = {'chart': {'result': [{'meta': {'symbol': 'EURUSD=X', 'currency': 'USD', 'instrumentType': 'CURRENCY'},
    'timestamp': [stamp('2026-11-30'), stamp('2026-12-01'), stamp('2026-12-02')],
    'indicators': {'quote': [{'close': [1.1, 1.2, 1.3]}]}}]}}
assert m['fx_rate'](doc, 'EUR', '2026-12-02')[1] == 1.2
assert m['fx_rate'](doc, 'GBP', '2026-12-02') is None
assert m['fx_rate'](doc, 'EUR', '2026-12-20') is None
`;
  assert.doesNotThrow(() => execFileSync("python3", ["-c", script], { stdio: "pipe" }));
});
