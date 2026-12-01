import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import type { recordProspectiveEntries } from "./valuation-research-prospective.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

type EntryRow = ReturnType<typeof recordProspectiveEntries>["rows"][number];
type Portfolios = Parameters<typeof recordProspectiveEntries>[2];
export type PublicEntryAttempt = {
  decision: ExchangeSession; entry: ExchangeSession; decisionLedgerSha256: string; entries: EntryRow[]; portfolios: Portfolios;
};

export function readPublicShadowEntryAttempts(entryRoot: string, formationHash: string, wanted?: ReadonlySet<string>) {
  const windows = join(entryRoot, "price-attempts");
  if (!existsSync(windows)) return [];
  return readdirSync(windows).flatMap((name) => {
    const step = join(windows, name, "steps", "entries");
    const path = join(step, "entry-intake.json");
    if (!existsSync(path)) return [];
    const receipt = JSON.parse(readFileSync(path, "utf8")) as {
      entryLedgerSha256: string; decisionLedgerSha256: string; mode: string; entryStates: Record<string, number>;
    };
    if (wanted && !wanted.has(receipt.entryLedgerSha256)) return [];
    const bytes = readFileSync(join(step, "entry-ledger.json"));
    assert.equal(sha256(bytes), receipt.entryLedgerSha256);
    assert.equal(receipt.mode, "registered-public-shadow-entry");
    assert.equal(receipt.decisionLedgerSha256, formationHash);
    const evidence = JSON.parse(bytes.toString("utf8")) as PublicEntryAttempt;
    assert.equal(evidence.decisionLedgerSha256, formationHash);
    assert.equal(evidence.entries.filter(({ status }) => status === "filled").length, receipt.entryStates.filled ?? 0);
    return [{ evidence, sha256: receipt.entryLedgerSha256 }];
  });
}

export function mergePublicEntryAttempts(attempts: { sha256: string; evidence: PublicEntryAttempt }[]) {
  assert.ok(attempts.length, "At least one immutable entry attempt is required.");
  const byDigest = new Map<string, PublicEntryAttempt>();
  for (const { sha256, evidence } of attempts) {
    const prior = byDigest.get(sha256);
    if (prior) assert.deepEqual(evidence, prior);
    else byDigest.set(sha256, evidence);
  }
  const ordered = [...byDigest].sort(([left], [right]) => left.localeCompare(right))
    .map(([sha256, evidence]) => ({ sha256, evidence }));
  const { decision, entry, decisionLedgerSha256, portfolios, entries: original } = ordered[0].evidence;
  const roster = original.map(({ securityId }) => securityId);
  assert.equal(new Set(roster).size, roster.length);
  for (const { evidence } of ordered) {
    assert.deepEqual(evidence.decision, decision);
    assert.deepEqual(evidence.entry, entry);
    assert.equal(evidence.decisionLedgerSha256, decisionLedgerSha256);
    assert.deepEqual(evidence.portfolios, portfolios);
    assert.deepEqual(evidence.entries.map(({ securityId }) => securityId), roster);
  }

  const conflicts: string[] = [];
  const entries = original.map((row, index) => {
    const reports = ordered.map(({ evidence }) => evidence.entries[index]);
    const marked = reports.filter(({ status }) => status !== "unresolved");
    if (marked.length) {
      assert.ok(marked.every(({ entryDate, quoteDate, status, price }) => entryDate === entry.date &&
        (status !== "filled" || (quoteDate === entry.date && price !== null && Number.isFinite(price) && price > 0))));
      const [first] = marked;
      if (marked.every(({ status, price }) => status === first.status && price === first.price)) return first;
      conflicts.push(row.securityId);
      return { ...row, status: "unresolved" as const, price: null, quoteDate: null,
        reason: "conflicting-entry-evidence", source: null };
    }
    return row;
  });
  const statuses = new Map(entries.map(({ securityId, status }) => [securityId, status]));
  const coverage = Object.fromEntries(Object.entries(portfolios).map(([name, { intended }]) => {
    const totals = { filledWeight: 0, cashWeight: 0, unresolvedWeight: 0 };
    for (const { securityId, weight } of intended) {
      const status = statuses.get(securityId);
      assert.ok(status);
      if (status === "filled") totals.filledWeight += weight;
      else if (status === "verified-unfilled") totals.cashWeight += weight;
      else totals.unresolvedWeight += weight;
    }
    return [name, totals];
  }));
  return {
    schemaVersion: 1, mode: "public-shadow-entry-reconciliation", decision, entry, decisionLedgerSha256,
    sourceAttemptSha256: ordered.map(({ sha256 }) => sha256), portfolios, entries, coverage,
    conflicts,
    entryStates: Object.fromEntries([...Map.groupBy(entries, ({ status }) => status)].map(([status, rows]) => [status, rows.length])),
  };
}
