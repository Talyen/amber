import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mergePublicEntryAttempts, type PublicEntryAttempt,
} from "../scripts/valuation-research-public-shadow-entry-merge.ts";

const decision = { date: "2026-12-31", closeAt: "2026-12-31T21:00:00.000Z" };
const entry = { date: "2027-01-04", closeAt: "2027-01-04T21:00:00.000Z" };
const portfolios = { comparator: { intended: [{ securityId: "NYSE:A:1", weight: 0.4 }, { securityId: "NASDAQ:B:2", weight: 0.6 }] } };

function attempt(sha256: string, prices: (number | null)[]): { sha256: string; evidence: PublicEntryAttempt } {
  return {
    sha256, evidence: { decision, entry, portfolios, decisionLedgerSha256: "frozen", entries: prices.map((price, index) => {
      const { securityId } = portfolios.comparator.intended[index];
      return { securityId, ticker: securityId.split(":")[1], entryDate: entry.date, price,
        quoteDate: price === null ? null : entry.date, status: price === null ? "unresolved" : "filled",
        reason: price === null ? "missing-scheduled-close" : null, source: price === null ? null : "official close" };
    }) },
  };
}

test("public shadow entry reconciliation preserves complementary fills from immutable retries", () => {
  const first = attempt("1", [14.2, null]);
  const later = attempt("2", [null, 19.5]);
  const combined = mergePublicEntryAttempts([later, first]);
  assert.deepEqual(combined, mergePublicEntryAttempts([first, later]));
  assert.deepEqual(combined, mergePublicEntryAttempts([first, later, first]));
  assert.deepEqual(combined.sourceAttemptSha256, ["1", "2"]);
  assert.deepEqual(combined.entries.map(({ price }) => price), [14.2, 19.5]);
  assert.deepEqual(combined.coverage.comparator, { filledWeight: 1, cashWeight: 0, unresolvedWeight: 0 });
});

test("conflicting official marks retain the original weight unresolved", () => {
  const combined = mergePublicEntryAttempts([attempt("1", [14.2, null]), attempt("2", [14.21, 19.5])]);
  assert.deepEqual(combined.conflicts, ["NYSE:A:1"]);
  assert.deepEqual(combined.entryStates, { unresolved: 1, filled: 1 });
  assert.deepEqual(combined.coverage.comparator, { filledWeight: 0.6, cashWeight: 0, unresolvedWeight: 0.4 });
});

test("a retry may not change the frozen weights or use a different entry date", () => {
  const baseline = attempt("1", [14.2, null]);
  const retry = attempt("2", [null, 19.5]);
  retry.evidence.portfolios = { comparator: { intended: [{ securityId: "NYSE:A:1", weight: 1 }] } };
  assert.throws(() => mergePublicEntryAttempts([baseline, retry]));
  retry.evidence.portfolios = portfolios;
  retry.evidence.entry = { date: "2027-01-05", closeAt: "2027-01-05T21:00:00.000Z" };
  assert.throws(() => mergePublicEntryAttempts([baseline, retry]));
});
