import assert from "node:assert/strict";
import { resolve } from "node:path";
import { restoreResearchStage } from "./valuation-research-archive-store.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { isFreezeTime, type ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { DecisionLedger, ForecastRow, recordProspectiveEntries } from "./valuation-research-prospective.ts";
import type { HoldingSourceRoster } from "./valuation-research-public-holding-sources.ts";
import { loadHostedProductEntryHead, loadHostedProductEntryRevision } from "./valuation-research-product-entry-store.ts";
import type { reconcileProductEntryAttempts } from "./valuation-research-product-entry-reconciliation.ts";

type HoldingFiles = Record<"manifest" | "forecasts" | "portfolios" | "entry", Buffer>;
type ProductEntry = ReturnType<typeof recordProspectiveEntries> & {
  schemaVersion: 1; quarter: string; recordedAt: string; decisionManifestSha256: string;
};

type ReconciledEntry = ReturnType<typeof reconcileProductEntryAttempts>["receipt"];

export function buildProductHoldingRoster(quarter: ProspectiveQuarter, files: HoldingFiles,
  revision?: { bytes: Buffer; sha256: string }): HoldingSourceRoster {
  const decisionSha256 = sha256(files.manifest);
  const originalSha256 = sha256(files.entry);
  const manifest = JSON.parse(files.manifest.toString("utf8")) as {
    schemaVersion: number; mode: string; quarter: ProspectiveQuarter; frozenAt: string;
    artifacts: { forecasts: string; portfolios: string }; rosterSize: number;
  };
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.mode, "prospective");
  assert.deepEqual(manifest.quarter, quarter);
  assert.ok(isFreezeTime(quarter, Date.parse(manifest.frozenAt)), "Expected a timely product decision freeze.");
  assert.equal(sha256(files.forecasts), manifest.artifacts.forecasts);
  assert.equal(sha256(files.portfolios), manifest.artifacts.portfolios);
  const forecasts = files.forecasts.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as ForecastRow);
  const portfolios = JSON.parse(files.portfolios.toString("utf8")) as DecisionLedger["portfolios"];
  const entry = JSON.parse(files.entry.toString("utf8")) as ProductEntry;
  assert.equal(entry.schemaVersion, 1);
  assert.equal(entry.quarter, quarter.id);
  assert.equal(entry.decisionManifestSha256, decisionSha256);
  assert.ok(Date.parse(entry.recordedAt) >= Date.parse(quarter.entry.closeAt), "Expected an after-close product entry receipt.");
  let reconciled: ReconciledEntry | undefined;
  if (revision) {
    assert.equal(sha256(revision.bytes), revision.sha256);
    reconciled = JSON.parse(revision.bytes.toString("utf8")) as ReconciledEntry;
    assert.equal(reconciled.mode, "product-entry-reconciliation");
    assert.equal(reconciled.originalEntrySha256, originalSha256);
    assert.equal(reconciled.decisionManifestSha256, decisionSha256);
    assert.equal(reconciled.quarter, quarter.id);
    assert.deepEqual(reconciled.entry, quarter.entry);
    assert.deepEqual(reconciled.decision, quarter.decision);
    assert.deepEqual(reconciled.portfolios, portfolios);
  }
  const rows = reconciled?.rows ?? entry.rows;
  const entries = new Map(rows.map((row) => [row.securityId, row]));
  assert.equal(entries.size, rows.length);
  const byId = new Map(forecasts.map((row) => [row.securityId, row]));
  assert.equal(byId.size, forecasts.length);
  assert.equal(forecasts.length, manifest.rosterSize);
  assert.equal(entries.size, forecasts.length);
  for (const row of forecasts) {
    const fill = entries.get(row.securityId);
    assert.ok(fill && fill.ticker === row.ticker && fill.entryDate === quarter.entry.date,
      "Product entries must refer to the frozen listings and exact execution session.");
  }
  const intended = new Set(Object.values(portfolios).flatMap(({ intended }) => intended.map(({ securityId }) => securityId)));
  assert.ok([...intended].every((id) => byId.has(id)), "A product holding is outside the frozen forecast roster.");
  const selected = forecasts.filter((row) => intended.has(row.securityId) ||
    (row.quote.status === "fresh" && row.quote.quoteDate === quarter.decision.date && (row.quote.price ?? 0) > 0 &&
      [row.legacy, row.incumbent, row.checkout].some(({ rankShareholderIrrPct }) => Number.isFinite(rankShareholderIrrPct))))
    .map(({ securityId, issuerId, ticker, exchange, size }) => ({ securityId, issuerId, ticker, exchange, size, classId: null }));
  return { scope: { quarter: quarter.id, decision: quarter.decision, entry: quarter.entry }, selected, portfolios,
    decisionSha256, entrySha256: revision?.sha256 ?? originalSha256,
    entryAttemptSha256: reconciled?.sourceAttemptSha256 ?? [originalSha256], portfolioSecurities: intended.size,
    entryStatuses: Object.fromEntries(rows.map(({ securityId, status }) => [securityId, status])) };
}

export async function readProductHoldingRoster(quarter: ProspectiveQuarter, pin?: { sha256: string; observedBy: number }) {
  const folders = { ledger: resolve("ledger"), store: resolve("objects") };
  const path = (file: string) => resolve(folders.ledger, quarter.id, file);
  const manifest = path("manifest.json"), forecasts = path("forecasts.jsonl");
  const portfolios = path("portfolios.json"), entry = path("entry.json");
  const keep = new Set([manifest, forecasts, portfolios, entry]);
  const files = new Map<string, Buffer>();
  function retain(file: string, bytes: Buffer) {
    if (keep.has(file)) files.set(file, bytes);
  }
  await restoreResearchStage(folders, quarter.id, "decision", retain);
  await restoreResearchStage(folders, quarter.id, "entry", retain);
  const original = {
    manifest: files.get(manifest)!, forecasts: files.get(forecasts)!, portfolios: files.get(portfolios)!, entry: files.get(entry)!,
  };
  if (pin) {
    const entryReceipt = JSON.parse(original.entry.toString("utf8")) as ProductEntry;
    assert.ok(Date.parse(entryReceipt.recordedAt) <= pin.observedBy, "The holding evidence predates its pinned entry.");
    if (pin.sha256 === sha256(original.entry)) return buildProductHoldingRoster(quarter, original);
    const revision = await loadHostedProductEntryRevision(quarter.id, pin.sha256, pin.observedBy);
    assert.ok(revision && revision.sha256 === pin.sha256, "The holding window's pinned entry revision is missing.");
    return buildProductHoldingRoster(quarter, original, revision);
  }
  const latest = await loadHostedProductEntryHead(quarter.id);
  return buildProductHoldingRoster(quarter, original, latest && latest.receipt.sourceAttemptSha256.length > 1 ? latest : undefined);
}
