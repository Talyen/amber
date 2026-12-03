/** Load the original product inputs and matching forecast ledger by digest. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CompanySnapshot, ScenarioAssumptions } from "../src/lib/finance.ts";

export type FrozenProductManifest = {
  createdAt: string;
  rows: number;
  inputs: { sha256: string };
  artifacts: Record<string, string>;
  deployment?: string;
  code?: { deployment?: Record<string, string> };
};

export type FrozenProductForecast = {
  route: string | null;
  earningsFallback?: boolean;
  assumptions: ScenarioAssumptions | null;
  withheldReason: string | null;
  fairValue: number | null;
  fairValueUpsidePct: number | null;
  irrPct: number | null;
  shareholderIrrPct: number | null;
  publishedReturnField: string | null;
  publishedReturnPct: number | null;
};

export type FrozenProductLedgerRow = {
  securityId: string;
  issuerId: string;
  ticker: string;
  quoteDate: string | null;
  quote: number | null;
  lastFiling: string | null;
  deployed: FrozenProductForecast | null;
  checkout: FrozenProductForecast | null;
  cashControl: unknown;
};

function checkedBytes(path: string, expected: string) {
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error(`Research artifact hash mismatch: ${path}`);
  return bytes.toString("utf8");
}

export function loadFrozenProduct(path: string, objectsDir?: string) {
  const manifest = JSON.parse(readFileSync(path, "utf8")) as FrozenProductManifest;
  const now = Date.parse(manifest.createdAt);
  if (!Number.isFinite(now) || !/^[a-f0-9]{64}$/.test(manifest.inputs.sha256)) throw new Error("Invalid snapshot manifest.");
  const objects = new URL("../.valuation-backtest/snapshots/objects/", import.meta.url);
  const { companies } = JSON.parse(checkedBytes(
    resolve(objectsDir ?? fileURLToPath(objects), manifest.inputs.sha256), manifest.inputs.sha256,
  )) as { companies: CompanySnapshot[] };
  const ledger = checkedBytes(resolve(dirname(path), "forecasts.jsonl"), manifest.artifacts["forecasts.jsonl"])
    .trim().split("\n").map((line) => JSON.parse(line)) as FrozenProductLedgerRow[];
  const previous = new Map(ledger.map(row => [row.securityId, row]));
  if (companies.length !== manifest.rows || previous.size !== manifest.rows || ledger.length !== manifest.rows) {
    throw new Error("Baseline ledger and input universe differ.");
  }
  const rows = companies.map(snapshot => {
    const securityId = `${snapshot.exchange}:${snapshot.ticker}:${snapshot.cik}`;
    if (!previous.has(securityId)) throw new Error(`Missing or duplicated security: ${securityId}`);
    const record = previous.get(securityId)!;
    previous.delete(securityId);
    return { securityId, snapshot, ledger: record };
  });
  return { capturedAt: manifest.createdAt, now, manifest, rows };
}
