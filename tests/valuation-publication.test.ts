import assert from "node:assert/strict";
import { test } from "node:test";
import operating from "../src/data/generated/operating-valuation-universe.json" with { type: "json" };
import bank from "../src/data/generated/bank-valuations.json" with { type: "json" };
import { valuationLookupsForSnapshot } from "../src/lib/official-valuation-reader.ts";
import { validateValuationSnapshot } from "../src/lib/valuation-snapshot.ts";
import { publicationErrors, valuationContentChanged } from "../scripts/valuation-verify-publication.ts";

test("publication verifies all securities using bank precedence and earlier operating values", () => {
  const snapshot = validateValuationSnapshot({ schemaVersion: 1, operating, bank });
  const { official } = valuationLookupsForSnapshot(snapshot);
  const rows = [...operating.valued, ...operating.withheld].map((row) => ({
    ticker: row.ticker,
    officialValuation: official(row.ticker, row.issuerId),
  }));
  assert.deepEqual(publicationErrors(snapshot, rows), []);
  const bankRow = rows.find((row) => row.ticker === "ZION");
  assert.equal(bankRow?.officialValuation.status, "valued");
  assert.ok(bankRow?.officialValuation.status === "valued" && bankRow.officialValuation.bank);
  const fallback = rows.find((row) => row.ticker === "NVDA");
  assert.ok(fallback?.officialValuation.status === "valued");

  const stale = structuredClone(rows);
  const changed = stale.find((row) => row.ticker === "ZION")!;
  if (changed.officialValuation.status === "valued") changed.officialValuation.fairValue += 1;
  assert.ok(publicationErrors(snapshot, stale).some((error) => error.includes("ZION")));
  assert.ok(publicationErrors(snapshot, rows.slice(1)).some((error) => error.includes("Expected")));
  assert.ok(publicationErrors(snapshot, [...rows, rows[0]]).some((error) => error.includes("duplicate")));
});

test("a withheld company under a new CIK does not fail publication, but a valued one does", () => {
  const snapshot = validateValuationSnapshot({ schemaVersion: 1, operating, bank });
  const { official } = valuationLookupsForSnapshot(snapshot);
  const priorCik = "0000000001";
  const index = (moved: string) => [...operating.valued, ...operating.withheld].map((row) => ({
    ticker: row.ticker,
    officialValuation: official(row.ticker, row.ticker === moved ? priorCik : row.issuerId),
  }));
  const withheld = operating.withheld.find((row) =>
    /^\d{10}$/.test(row.issuerId) && official(row.ticker, row.issuerId).status === "unavailable")!;
  assert.deepEqual(publicationErrors(snapshot, index(withheld.ticker)), []);
  assert.deepEqual(publicationErrors(snapshot, index("NVDA")), ["NVDA does not match the published valuation."]);
  assert.deepEqual(publicationErrors(snapshot, index("ZION")), ["ZION does not match the published valuation."]);
});

test("publication skips provenance-only changes and refreshes changed valuation data", () => {
  const previous = validateValuationSnapshot({ schemaVersion: 1, operating, bank });
  const current = structuredClone(previous);
  current.operating.inputSha256 = "a".repeat(64);
  current.operating.snapshotSha256 = "b".repeat(64);
  current.bank.sourceSha256 = "c".repeat(64);
  assert.equal(valuationContentChanged(current, previous), false);

  current.operating.valued[0].formationPriceUsdPerShare += 1;
  assert.equal(valuationContentChanged(current, previous), true);
});
