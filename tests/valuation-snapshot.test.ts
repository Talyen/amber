import assert from "node:assert/strict";
import { test } from "node:test";
import operating from "../src/data/generated/operating-valuation-universe.json" with { type: "json" };
import bank from "../src/data/generated/bank-valuations.json" with { type: "json" };
import { validateValuationSnapshot } from "../src/lib/valuation-snapshot.ts";
import { getRefreshedOperatingCompanyShadowLookup } from "../src/lib/operating-valuation/company-shadow.ts";

const snapshot = { schemaVersion: 1 as const, operating, bank };

test("complete valuation snapshot covers the live universe and retains verified earlier values", () => {
  const verified = validateValuationSnapshot(snapshot);
  assert.equal(verified.operating.valued.length + verified.operating.withheld.length, 747);
  const lookup = getRefreshedOperatingCompanyShadowLookup(verified);
  assert.equal(lookup("TSM", "1046179")?.status, "valued");
  assert.equal(lookup("ANT", "2130357")?.status, "withheld");
  assert.equal(lookup("AAPL", "320193")?.status, "valued");
  assert.equal(lookup("GOOGL", "1652044")?.status, "valued");
  assert.equal(lookup("GOOGL", "1652044")?.formationSession, "2026-12-01");
});

test("rejects a partial or internally inconsistent published snapshot", () => {
  const partial = structuredClone(snapshot);
  partial.operating.valued.length = 1;
  assert.throws(() => validateValuationSnapshot(partial));
  const damaged = structuredClone(snapshot);
  damaged.operating.valued[0].targets[1].currentEquivalentUsdPerShare *= 2;
  assert.throws(() => validateValuationSnapshot(damaged));
});

test("rejects duplicate, nonfinite and out-of-order operating effects before publication", () => {
  const copy = structuredClone(validateValuationSnapshot(snapshot));
  const row = copy.operating.valued[0];
  const price = { assumption: "10% lower closing price", changeUsdPerShare: -20 };
  row.sensitivityEffects = [price];
  assert.doesNotThrow(() => validateValuationSnapshot(copy));
  for (const effects of [[price, price], [{ ...price, changeUsdPerShare: NaN }],
    [{ assumption: "Flat operating margin", changeUsdPerShare: 1 }, price]]) {
    row.sensitivityEffects = effects;
    assert.throws(() => validateValuationSnapshot(copy), /sensitivity/);
  }
});
