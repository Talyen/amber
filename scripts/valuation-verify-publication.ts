/** Verify that the public search index serves the complete published valuation snapshot. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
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

/** The digests track research inputs and are never exposed by the product reader. */
export function valuationContentChanged(current: ValuationSnapshot, previous: ValuationSnapshot): boolean {
  const content = (snapshot: ValuationSnapshot) => ({
    ...snapshot,
    operating: { ...snapshot.operating, inputSha256: null, snapshotSha256: null },
    bank: { ...snapshot.bank, sourceSha256: null },
  });
  return !isDeepStrictEqual(content(current), content(previous));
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
    let expected = official(ticker, source.issuerId);
    // Without an estimate there is no value to attach to the wrong issuer. The roster can lack an SEC
    // identity, or adopt a reorganized CIK before the product does, so read it by the index identity.
    if (expected.status === "unavailable") {
      expected = official(ticker, typeof actual?.issuerId === "string" ? actual.issuerId : null);
    }
    if (!sameValue(expected, actual)) {
      errors.push(`${ticker} does not match the published valuation.`);
    }
  }
  return errors;
}

async function main() {
  const [snapshotFile, payloadFile, productUrl] = process.argv.slice(2);
  assert.ok(snapshotFile && payloadFile, "Usage: valuation-verify-publication <snapshot.json> <search-index.json>");
  const snapshot = validateValuationSnapshot(JSON.parse(readFileSync(snapshotFile, "utf8")));
  const errors = publicationErrors(snapshot, JSON.parse(readFileSync(payloadFile, "utf8")));
  if (errors.length) {
    console.error(`Valuation publication mismatch: ${errors.slice(0, 12).join(" ")}`);
    if (errors.length > 12) console.error(`And ${errors.length - 12} more mismatches.`);
    process.exitCode = 1;
    return;
  }
  if (productUrl) {
    const { official } = valuationLookupsForSnapshot(snapshot);
    const samples = snapshot.operating.valued.filter(row => row.sensitivityEffects);
    assert.ok(samples.length === snapshot.operating.valued.length, "New operating estimates must include their drivers.");
    const selected = new Set([samples[0], ...samples.filter(row => ["MU", "TSM"].includes(row.ticker))]);
    for (const row of selected) {
      const estimate = official(row.ticker, row.issuerId);
      if (estimate.status !== "valued" || estimate.bank) continue;
      const response = await fetch(new URL(`/api/public/t/${row.ticker}?format=json`, productUrl),
        { signal: AbortSignal.timeout(15000) });
      assert.ok(response.ok, `Company endpoint failed for ${row.ticker}.`);
      const body = await response.json();
      assert.ok(sameValue(estimate, body.officialValuation) && sameValue(body.valuationSensitivity, {
        ticker: row.ticker, issuerId: row.issuerId, asOf: estimate.valuationDate, target: estimate.fiveYearTarget,
        fairValue: estimate.fairValue, effects: row.sensitivityEffects,
      }), `Company valuation and drivers do not match the snapshot for ${row.ticker}.`);
    }
  }
  console.log(`Public index matches the published valuations for ${snapshot.operating.valued.length + snapshot.operating.withheld.length} securities.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
