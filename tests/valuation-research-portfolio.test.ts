import assert from "node:assert/strict";
import { test } from "node:test";
import { selectTopFifth } from "../scripts/valuation-research-portfolio.ts";

test("research portfolio retains both classes and shares cutoff weights while counting distinct issuers", () => {
  const rows = Array.from({ length: 10 }, (_, n) => ({
    securityId: `security-${n}`,
    issuerId: `issuer-${n === 1 ? 0 : n}`,
    score: n === 0 ? 3 : n < 4 ? 2 : 1,
  }));
  assert.deepEqual(selectTopFifth(rows, 10).intended, []);
  const portfolio = selectTopFifth(rows, 9);
  assert.equal(portfolio.issuerCount, 9);
  assert.deepEqual(portfolio.intended, [
    { securityId: "security-0", weight: 1 / 2 },
    { securityId: "security-1", weight: 1 / 6 },
    { securityId: "security-2", weight: 1 / 6 },
    { securityId: "security-3", weight: 1 / 6 },
  ]);
  assert.deepEqual(selectTopFifth(rows.toReversed(), 9), portfolio);
  assert.throws(() => selectTopFifth([...rows, rows[0]]), /appears more than once/);
});
