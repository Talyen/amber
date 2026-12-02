import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { restoreMarketBackup } from "./valuation-research-market-backup.ts";
import { listHostedMarketBackups, loadHostedMarketBackup, type HostedMarketBackupMetadata } from "./valuation-research-monthly-backup-store.ts";

type Revision = HostedMarketBackupMetadata & { month: string };
type MarketDirectory = "prospective-market-holding-monthly" | "prospective-benchmark-monthly";
type Options = {
  list?: typeof listHostedMarketBackups;
  load?: typeof loadHostedMarketBackup;
  include?: (revision: Revision) => boolean;
  directories?: readonly MarketDirectory[];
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
        mkdirSync(target, { recursive: true, mode: 0o700 });
        writeFileSync(to, bytes, { flag: "wx", mode: 0o600 });
      }
    }
  }
}

/** Restore pinned, verified revisions into a private workspace. */
export async function restoreHostedMarketMonths(root: string, months: readonly string[], options: Options = {}) {
  assert.equal(new Set(months).size, months.length, "Market restoration months must be distinct.");
  assert.ok(months.every((month) => /^\d{4}-(0[1-9]|1[0-2])$/.test(month)));
  const directories = options.directories ?? ["prospective-market-holding-monthly", "prospective-benchmark-monthly"];
  assert.ok(directories.every((name) => name === "prospective-market-holding-monthly" || name === "prospective-benchmark-monthly"));
  assert.equal(new Set(directories).size, directories.length);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const list = options.list ?? listHostedMarketBackups;
  const load = options.load ?? loadHostedMarketBackup;
  const restored: Revision[] = [];
  const scratch = mkdtempSync(join(root, ".monthly-restore-"));
  try {
    for (const month of months) {
      const revisions = (await list("registered", month)).filter(options.include ?? (() => true));
      for (const revision of revisions) {
        assert.equal(revision.month, month);
        const stored = await load("registered", month, revision.selectionSha256);
        assert.ok(stored && stored.sha256 === revision.sha256, "A hosted monthly revision is missing or changed.");
        const file = join(scratch, `${restored.length}.gz`), target = join(scratch, `revision-${restored.length}`);
        writeFileSync(file, stored.bytes, { flag: "wx", mode: 0o600 });
        const checked = restoreMarketBackup(file, target, stored.sha256);
        assert.ok(checked.month === month && checked.benchmark === revision.benchmark &&
          checked.holdingReceipts === revision.holdingReceipts, "Hosted monthly backup metadata disagrees with its contents.");
        for (const name of directories) mergeVerifiedTree(join(target, name), join(root, name));
        rmSync(file);
        rmSync(target, { recursive: true, force: true });
        restored.push(revision);
      }
    }
    return restored;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
