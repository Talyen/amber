/** Reconstruct the deployed valuation code recorded by the product snapshot. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CompanySnapshot } from "../src/lib/finance.ts";

export function frozenDeployedProductInput(company: CompanySnapshot) {
  return {
    ...company,
    lastFiling: { date: company.lastFiling.date },
    annuals: company.annuals.map(({ cashAndEquiv: _cash, totalDebt: _debt, ...row }) => ({
      ...row, operatingIncome: row.operatingIncome ?? undefined, netIncome: row.netIncome ?? undefined,
    })),
  };
}

type DeployedIndex = { fairValue?: number; fairValueUpsidePct?: number };
type DeployedEntry = (company: ReturnType<typeof frozenDeployedProductInput>, now: number) => DeployedIndex;

export async function loadFrozenDeployedEntry(code: Record<string, string>, objectsDir: string) {
  const entry = "data/search-index.ts";
  assert.ok(Object.hasOwn(code, entry), "The snapshot does not pin the deployed search-index engine.");
  const root = mkdtempSync(join(tmpdir(), "amber-frozen-deployed-"));
  try {
    for (const [name, digest] of Object.entries(code)) {
      assert.ok(/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.ts$/.test(name), `Invalid frozen source path: ${name}`);
      assert.match(digest, /^[a-f0-9]{64}$/);
      const bytes = readFileSync(join(objectsDir, digest));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, `Deployed source digest differs for ${name}.`);
      const destination = join(root, name);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, bytes, { flag: "wx" });
    }
    const loaded = await import(pathToFileURL(join(root, entry)).href) as { buildSearchIndexEntry: DeployedEntry };
    assert.equal(typeof loaded.buildSearchIndexEntry, "function");
    return loaded.buildSearchIndexEntry;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
