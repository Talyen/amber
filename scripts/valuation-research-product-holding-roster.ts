import assert from "node:assert/strict";
import { resolve } from "node:path";
import { restoreResearchStage } from "./valuation-research-archive-store.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { isFreezeTime, type ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { DecisionLedger, ForecastRow, recordProspectiveEntries } from "./valuation-research-prospective.ts";
import type { HoldingSourceRoster } from "./valuation-research-public-holding-sources.ts";

type HoldingFiles = Record<"manifest" | "forecasts" | "portfolios" | "entry", Buffer>;
type ProductEntry = ReturnType<typeof recordProspectiveEntries> & {
  schemaVersion: 1; quarter: string; recordedAt: string; decisionManifestSha256: string;
};

export function buildProductHoldingRoster(quarter: ProspectiveQuarter, files: HoldingFiles): HoldingSourceRoster {
  const decisionSha256 = sha256(files.manifest);
  const entrySha256 = sha256(files.entry);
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
  const entries = new Map(entry.rows.map((row) => [row.securityId, row]));
  assert.equal(entries.size, entry.rows.length);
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
    decisionSha256, entrySha256, entryAttemptSha256: [entrySha256], portfolioSecurities: intended.size,
    entryStatuses: Object.fromEntries(entry.rows.map(({ securityId, status }) => [securityId, status])) };
}

export async function readProductHoldingRoster(quarter: ProspectiveQuarter) {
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
  return buildProductHoldingRoster(quarter, {
    manifest: files.get(manifest)!, forecasts: files.get(forecasts)!, portfolios: files.get(portfolios)!, entry: files.get(entry)!,
  });
}
