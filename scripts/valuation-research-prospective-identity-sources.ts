import assert from "node:assert/strict";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";

const bundleName = "identity-source-bundle";
export const identitySourceReceipt = "identity-source-capture.json";
type Source = { file: string; url: string };

export type IdentitySourceDelivery = { observedAt: string; sources: Record<string, { source: string; sha256: string }> };

export function identitySourceDirectory(root: string) {
  const bundle = join(root, bundleName);
  return existsSync(bundle) ? bundle : root;
}

export async function captureIdentitySources(root: string, decisionClose: string, requests: readonly Source[],
  download: (source: Source) => Promise<Buffer>) {
  const existing = identitySourceDirectory(root);
  if (existsSync(join(existing, identitySourceReceipt))) return existing;
  assert.equal(existing, root, "The published SEC identity bundle is missing its receipt.");
  const cutoff = Date.parse(decisionClose);
  assert.ok(Date.now() < cutoff, "The public identity capture must precede the registered close.");
  const staged = mkdtempSync(join(root, ".identity-sources-"));
  try {
    const sources: IdentitySourceDelivery["sources"] = {};
    for (const request of requests) {
      const { file, url } = request;
      const bytes = await download(request);
      writeFileSync(join(staged, file), bytes, { flag: "wx", mode: 0o600 });
      sources[file] = { source: url, sha256: sha256(bytes) };
    }
    const observed = Date.now();
    assert.ok(observed < cutoff, "The source collection ended after the formation decision.");
    writeFileSync(join(staged, identitySourceReceipt), JSON.stringify({ observedAt: new Date(observed).toISOString(), sources }) + "\n",
      { flag: "wx", mode: 0o600 });
    const published = join(root, bundleName);
    try {
      renameSync(staged, published);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") ||
        !existsSync(join(published, identitySourceReceipt))) throw error;
    }
    return published;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
