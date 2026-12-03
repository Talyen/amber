/** Verify that the public search index serves the complete published valuation snapshot. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { valuationLookupsForSnapshot } from "../src/lib/official-valuation-reader.ts";
import { validateValuationSnapshot, type ValuationSnapshot } from "../src/lib/valuation-snapshot.ts";

function sameValue(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "number" && typeof actual === "number") {
    return Number.isFinite(expected) && Number.isFinite(actual) &&
      Math.abs(expected - actual) <= Math.max(1, Math.abs(expected)) * 1e-10;
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length &&
      expected.every((value, index) => sameValue(value, actual[index]));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
    const expectedObject = expected as Record<string, unknown>;
    const actualObject = actual as Record<string, unknown>;
    const keys = Object.keys(expectedObject).filter((key) => expectedObject[key] !== undefined).sort();
    return sameValue(keys, Object.keys(actualObject).sort()) &&
      keys.every((key) => sameValue(expectedObject[key], actualObject[key]));
  }
  return expected === actual;
}

export function publicationErrors(snapshot: ValuationSnapshot, payload: unknown): string[] {
  if (!Array.isArray(payload)) return ["The search index is not an array."];
  const expectedRows = [...snapshot.operating.valued, ...snapshot.operating.withheld];
  const expectedByTicker = new Map(expectedRows.map((row) => [row.ticker, row]));
  const actualByTicker = new Map<string, Record<string, unknown>>();
  const errors: string[] = [];
  for (const value of payload) {
    if (!value || typeof value !== "object" || typeof value.ticker !== "string" || actualByTicker.has(value.ticker)) {
      return ["The search index contains a missing or duplicate ticker."];
    }
    actualByTicker.set(value.ticker, value);
  }
  if (actualByTicker.size !== expectedByTicker.size) {
    errors.push(`Expected ${expectedByTicker.size} securities, received ${actualByTicker.size}.`);
  }

  const { official } = valuationLookupsForSnapshot(snapshot);
  for (const [ticker, source] of expectedByTicker) {
    const row = actualByTicker.get(ticker);
    if (!row) {
      errors.push(`${ticker} is missing from the index.`);
      continue;
    }
    const actual = row.officialValuation as { issuerId?: unknown } | undefined;
    // Some withheld listings have no SEC identity in the source roster. Their
    // current index identity still resolves through the same shared reader.
    const issuer = /^\d{10}$/.test(source.issuerId)
      ? source.issuerId : typeof actual?.issuerId === "string" ? actual.issuerId : null;
    if (!sameValue(official(ticker, issuer), actual)) {
      errors.push(`${ticker} does not match the published valuation.`);
    }
  }
  return errors;
}

async function main() {
  const [snapshotFile, payloadFile] = process.argv.slice(2);
  assert.ok(snapshotFile && payloadFile, "Usage: valuation-verify-publication <snapshot.json> <search-index.json>");
  const snapshot = validateValuationSnapshot(JSON.parse(readFileSync(snapshotFile, "utf8")));
  const errors = publicationErrors(snapshot, JSON.parse(readFileSync(payloadFile, "utf8")));
  if (errors.length) {
    console.error(`Valuation publication mismatch: ${errors.slice(0, 12).join(" ")}`);
    if (errors.length > 12) console.error(`And ${errors.length - 12} more mismatches.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Public index matches the published valuations for ${snapshot.operating.valued.length + snapshot.operating.withheld.length} securities.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
