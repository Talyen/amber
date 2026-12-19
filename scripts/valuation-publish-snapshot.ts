import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { validateValuationSnapshot } from "../src/lib/valuation-snapshot.ts";
import { valuationContentChanged } from "./valuation-verify-publication.ts";

const args = process.argv.slice(2);
const reitFlagIndex = args.indexOf("--reit");
let reitFile: string | undefined;
if (reitFlagIndex >= 0) {
  reitFile = args[reitFlagIndex + 1];
  args.splice(reitFlagIndex, 2);
}
const [operatingFile, bankFile, outputFile, previousFile, universeFile] = args;
assert.ok(operatingFile && bankFile && outputFile, "Usage: valuation-publish-snapshot <operating.json> <banks.json> <output.json> [previous.json] [universe.json] [--reit <reits.json>]");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const snapshot = validateValuationSnapshot({
  schemaVersion: 1,
  operating: read(operatingFile),
  bank: read(bankFile),
  ...(reitFile ? { reit: read(reitFile) } : {}),
});
const operating = snapshot.operating;
assert.ok(operating.valued.length + operating.withheld.length >= 650, "The captured universe is incomplete.");
let universe: Set<string> | undefined;
if (universeFile) {
  const rows = read(universeFile) as { ticker: string }[];
  assert.ok(Array.isArray(rows) && rows.length >= 650, "The requested universe is incomplete.");
  universe = new Set(rows.map((row) => row.ticker.toUpperCase().replaceAll(".", "-")));
  assert.equal(universe.size, rows.length, "The requested universe has duplicate tickers.");
  const captured = [...operating.valued, ...operating.withheld].map((row) => row.ticker);
  assert.equal(captured.length, universe.size, "The capture omits requested securities.");
  assert.ok(captured.every((ticker) => universe!.has(ticker)), "The capture includes an unexpected security.");
  assert.ok([...snapshot.bank.valuations, ...snapshot.bank.unavailable].every((row) => universe!.has(row.ticker)),
    "The bank snapshot includes an unexpected security.");
}
const previous = previousFile ? validateValuationSnapshot(read(previousFile)) : null;
if (previous) {
  assert.ok(operating.formationSession >= previous.operating.formationSession, "The snapshot would move backwards in time.");
  assert.ok(operating.valued.length >= previous.operating.valued.length * 0.9, "The operating coverage fell by more than 10 percent.");
  const currentBanks = new Set([...snapshot.bank.valuations, ...snapshot.bank.unavailable]
    .map((row) => `${row.ticker}/${row.issuerId}`));
  for (const row of [...previous.bank.valuations, ...previous.bank.unavailable]) {
    assert.ok((universe && !universe.has(row.ticker)) || currentBanks.has(`${row.ticker}/${row.issuerId}`),
      `The prior bank valuation for ${row.ticker} is missing without an explanation.`);
  }
  const currentTickers = new Set(operating.valued.map((row) => `${row.ticker}/${row.issuerId}`));
  const largest = previous.operating.valued.filter((row) => row.capitalizationUsd >= 100_000_000_000);
  const retainedLargest = largest.filter((row) => currentTickers.has(`${row.ticker}/${row.issuerId}`));
  assert.ok(retainedLargest.length >= largest.length * 0.9, "Large-company coverage fell by more than 10 percent.");
}
const serialized = JSON.stringify(snapshot) + "\n";
assert.ok(Buffer.byteLength(serialized) <= 1_500_000, "The snapshot exceeds the hosted read limit.");
writeFileSync(outputFile, serialized, { flag: "wx" });
console.log(JSON.stringify({ formationSession: operating.formationSession, operatingValued: operating.valued.length,
  operatingWithheld: operating.withheld.length, bankValued: snapshot.bank.valuations.length,
  bankUnavailable: snapshot.bank.unavailable.length, bytes: Buffer.byteLength(serialized),
  contentChanged: previous === null || valuationContentChanged(snapshot, previous) }));
