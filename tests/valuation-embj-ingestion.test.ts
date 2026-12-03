import { strict as assert } from "node:assert";
import { test } from "node:test";
import { normalizeShareCountToMillions } from "../scripts/ingest-edgar.ts";

test("Embraer SEC shares are converted to the unit quoted on the requested date", () => {
  const shares = 732_412_025;
  const cik = "0001355444";
  assert.equal(normalizeShareCountToMillions(shares, "EMBJ", 0, cik, "2026-11-15"), 183);
  assert.equal(normalizeShareCountToMillions(shares, "EMBJ", 0, cik, "2026-11-16"), 732);
});

test("the valuation publisher does not apply an already normalized depositary split twice", async () => {
  const { execFileSync } = await import("node:child_process");
  const script = String.raw`
import runpy
m = runpy.run_path('scripts/valuation-universe-operating.py')
apply = m['shares_after_splits']
event = {'effective': '2026-11-16', 'newPerOld': 4, 'newOrdinaryPerListedShare': 1}
ratio = {'effective': '2026-11-16', 'newOrdinaryPerListedShare': 1}
filing = {'filed': '2026-11-10'}
assert apply(filing, {'current': 732, 'prior': 728}, [event], ratio)['current'] == 732
assert apply(filing, {'current': 183, 'prior': 182}, [event], None)['current'] == 732
assert apply({'filed': '2026-11-20'}, {'current': 732, 'prior': 728}, [event], None) is None
`;
  assert.doesNotThrow(() => execFileSync("python3", ["-B", "-c", script], { stdio: "pipe" }));
});
