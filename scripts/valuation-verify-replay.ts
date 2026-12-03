import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const [publishedFile, replayFile] = process.argv.slice(2);
assert.ok(publishedFile && replayFile, "Usage: valuation-verify-replay <published.json> <replay.json>");
const published = JSON.parse(readFileSync(publishedFile, "utf8")) as unknown;
const replay = JSON.parse(readFileSync(replayFile, "utf8")) as unknown;

function compare(expected: unknown, actual: unknown, path: string): void {
  if (typeof expected === "number" && typeof actual === "number") {
    assert.ok(Number.isFinite(expected) && Number.isFinite(actual) && Math.sign(expected) === Math.sign(actual) &&
      Math.abs(expected - actual) <= 1e-12 + Math.max(Math.abs(expected), Math.abs(actual)) * 1e-12,
    `Number differs at ${path}.`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual) && actual.length === expected.length, `Array differs at ${path}.`);
    expected.forEach((item, index) => compare(item, actual[index], `${path}[${index}]`));
    return;
  }
  if (expected && typeof expected === "object") {
    assert.ok(actual && typeof actual === "object" && !Array.isArray(actual), `Object differs at ${path}.`);
    const expectedObject = expected as Record<string, unknown>;
    const actualObject = actual as Record<string, unknown>;
    assert.deepEqual(Object.keys(actualObject).sort(), Object.keys(expectedObject).sort(), `Keys differ at ${path}.`);
    for (const key of Object.keys(expectedObject)) compare(expectedObject[key], actualObject[key], `${path}.${key}`);
    return;
  }
  assert.equal(actual, expected, `Value differs at ${path}.`);
}

compare(published, replay, "snapshot");
console.log("Valuation replay matches the published snapshot within floating-point tolerance.");
