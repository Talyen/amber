import assert from "node:assert/strict";

/** Permit machine roundoff in recomputed JSON while preserving discrete values and structure. */
export function compareReplayJson(actual: unknown, expected: unknown) {
  let roundoff = 0;
  function compare(a: unknown, b: unknown, path: string): void {
    if (a === b) return;
    if (typeof a === "number" && typeof b === "number" && !(Number.isInteger(a) && Number.isInteger(b))) {
      const tolerance = 1e-12 * Math.max(1, Math.abs(a), Math.abs(b));
      assert.ok(Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tolerance,
        `Replay value at ${path} is ${a}, expected ${b}.`);
      roundoff += 1;
      return;
    }
    if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
      assert.equal(Array.isArray(a), Array.isArray(b), `Replay type differs at ${path}.`);
      const expectedKeys = Object.keys(b).sort();
      assert.deepEqual(Object.keys(a).sort(), expectedKeys, `Replay keys differ at ${path}.`);
      for (const key of expectedKeys) {
        compare((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
      }
      return;
    }
    assert.deepEqual(a, b, `Replay value differs at ${path}.`);
  }
  compare(actual, expected, "$");
  return roundoff;
}
