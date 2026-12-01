import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { listCapturedQuarters } from "./valuation-research-archive-store.ts";
import { restoreHostedPublicHoldingInput } from "./valuation-research-hosted-holding-input.ts";
import { restoreMarketBackup, syncMarketBackups } from "./valuation-research-market-backup.ts";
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

function mergeVerifiedTree(source: string, target: string) {
  if (!existsSync(source)) return;
  for (const name of readdirSync(source).sort()) {
    const from = join(source, name), to = join(target, name);
    const stat = lstatSync(from);
    assert.ok(!stat.isSymbolicLink(), "Unexpected link in restored market evidence.");
    if (stat.isDirectory()) {
      if (existsSync(to)) assert.ok(lstatSync(to).isDirectory());
      else mkdirSync(to, { recursive: true, mode: 0o700 });
      mergeVerifiedTree(from, to);
    } else {
      assert.ok(stat.isFile());
      const bytes = readFileSync(from);
      if (existsSync(to)) assert.deepEqual(readFileSync(to), bytes, `Conflicting archived market evidence: ${to}`);
      else {
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        writeFileSync(to, bytes, { flag: "wx", mode: 0o600 });
      }
    }
  }
}

export async function prepareHostedHoldingMonth(root: string, staging: string, quarter: string, month: string, options: Options = {}) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.match(month, /^\d{4}-(0[1-9]|1[0-2])$/);
  assert.ok(!existsSync(root) || readdirSync(root).length === 0, "Use an empty hosted holding workspace.");
  assert.ok(!existsSync(staging) || readdirSync(staging).length === 0, "Use an empty hosted backup staging directory.");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const list = options.list ?? listHostedMarketBackups;
  const load = options.load ?? loadHostedMarketBackup;
  const revisions = await list("registered", month);
  const scratch = mkdtempSync(join(root, ".monthly-restore-"));
  try {
    for (const [index, revision] of revisions.entries()) {
      const stored = await load("registered", month, revision.selectionSha256);
      assert.ok(stored && stored.sha256 === revision.sha256, "A hosted monthly revision is missing or changed.");
      const file = join(scratch, `${index}.gz`), restored = join(scratch, `revision-${index}`);
      writeFileSync(file, stored.bytes, { flag: "wx", mode: 0o600 });
      restoreMarketBackup(file, restored, stored.sha256);
      for (const name of ["prospective-market-holding-monthly", "prospective-benchmark-monthly"]) {
        mergeVerifiedTree(join(restored, name), join(root, name));
      }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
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
