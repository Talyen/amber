import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { listCapturedQuarters } from "./valuation-research-archive-store.ts";
import { restoreHostedPublicHoldingInput } from "./valuation-research-hosted-holding-input.ts";
import { syncMarketBackups } from "./valuation-research-market-backup.ts";
import { restoreHostedMarketMonths } from "./valuation-research-hosted-market-restore.ts";
import { listHostedMarketBackups, loadHostedMarketBackup } from "./valuation-research-monthly-backup-store.ts";
import { collectBoundedHoldingMonth, type HoldingSeries } from "./valuation-research-holding-collection.ts";
import type { holdingSourceFetcher, HoldingSourceRoster } from "./valuation-research-public-holding-sources.ts";

// The caller must provide an isolated empty workspace and separately publish
// returned files only after coordinating concurrent monthly writers.
type Options = {
  list?: typeof listHostedMarketBackups;
  load?: typeof loadHostedMarketBackup;
  publicInput?: typeof restoreHostedPublicHoldingInput;
  productEntries?: typeof listCapturedQuarters;
  roster?: (series: HoldingSeries, attempts?: readonly string[]) => HoldingSourceRoster | Promise<HoldingSourceRoster>;
  fetchSource?: ReturnType<typeof holdingSourceFetcher>;
};

export async function prepareHostedHoldingMonth(root: string, staging: string, quarter: string, month: string, options: Options = {}) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.match(month, /^\d{4}-(0[1-9]|1[0-2])$/);
  assert.ok(!existsSync(root) || readdirSync(root).length === 0, "Use an empty hosted holding workspace.");
  assert.ok(!existsSync(staging) || readdirSync(staging).length === 0, "Use an empty hosted backup staging directory.");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const list = options.list ?? listHostedMarketBackups;
  const load = options.load ?? loadHostedMarketBackup;
  const revisions = await restoreHostedMarketMonths(root, [month], { list, load });
  const publicInput = await (options.publicInput ?? restoreHostedPublicHoldingInput)(root, quarter);
  const productAvailable = (await (options.productEntries ?? listCapturedQuarters)("entry")).includes(quarter);
  const results = [];
  for (const series of ["public", "product"] as const) {
    if (series === "public" ? publicInput.status !== "restored" : !productAvailable) {
      results.push({ status: "awaiting-entry-evidence" as const, quarter, month, series });
      continue;
    }
    results.push(await collectBoundedHoldingMonth(root, quarter, month, series, {
      ...(options.roster ? { readRoster: (attempts) => options.roster!(series, attempts) } : {}),
      ...(options.fetchSource ? { fetchSource: options.fetchSource } : {}),
    }));
  }
  if (!results.some((result) => result.status === "collected")) return { quarter, month, results, staged: [] };
  const later = await list("registered", month);
  assert.deepEqual(later.map(({ selectionSha256, sha256 }) => [selectionSha256, sha256]),
    revisions.map(({ selectionSha256, sha256 }) => [selectionSha256, sha256]), "Hosted monthly revisions changed during collection; retry with a fresh workspace.");
  const backup = syncMarketBackups(root, staging);
  return { quarter, month, results, staged: backup.staged };
}
