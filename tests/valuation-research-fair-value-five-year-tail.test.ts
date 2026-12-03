import assert from "node:assert/strict";
import test from "node:test";
import { applyProvisionalTail } from "../scripts/valuation-research-fair-value-five-year-tail-score.ts";

test("a tail flag or missing original proof withholds the price", () => {
  const known = { price: 150, reason: "observed", split: true };
  assert.deepEqual(applyProvisionalTail(known, []), { price: 150, reason: "provisional-no-tail-lead" });
  for (const flag of ["market-split", "filing-split-interval", "nasdaq-action-headline", "sec-form25"]) {
    assert.deepEqual(applyProvisionalTail(known, [flag]), { price: null, reason: "tail-action-lead" });
  }
  assert.deepEqual(applyProvisionalTail({ price: null, reason: "missing-original-action-path", split: false }, []),
    { price: null, reason: "missing-original-action-path" });
});
