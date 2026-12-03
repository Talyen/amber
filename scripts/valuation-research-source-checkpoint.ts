import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadHostedSource, saveHostedSource } from "./valuation-research-hosted-source.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

type Part = { sha256: string; bytes: number };
type Checkpoint = {
  version: 1;
  createdAtUtc: string;
  sourceRevision: string;
  prerequisiteRevision: string;
  sourceRef: string;
  bundle: Part;
  parts: Part[];
};

const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const partBytes = 3 * 1024 * 1024;

function bundleHead(path: string, checkpoint: Pick<Checkpoint, "sourceRef" | "sourceRevision">) {
  const line = execFileSync("git", ["bundle", "list-heads", path], { encoding: "utf8" }).trim();
  assert.equal(line, `${checkpoint.sourceRevision} ${checkpoint.sourceRef}`, "Bundle head differs from the checkpoint.");
}

async function save(prerequisiteRevision: string, sourceRef: string, receiptPath: string) {
  assert.match(prerequisiteRevision, commitPattern);
  assert.ok(sourceRef.startsWith("refs/heads/"), "Supply a full branch ref.");
  execFileSync("git", ["check-ref-format", sourceRef]);
  const sourceRevision = execFileSync("git", ["rev-parse", "--verify", `${sourceRef}^{commit}`], { encoding: "utf8" }).trim();
  assert.match(sourceRevision, commitPattern);
  assert.notEqual(sourceRevision, prerequisiteRevision);
  execFileSync("git", ["merge-base", "--is-ancestor", prerequisiteRevision, sourceRevision]);
  const temp = mkdtempSync(join(tmpdir(), "amber-source-checkpoint-"));
  try {
    const path = join(temp, "source.bundle");
    execFileSync("git", ["bundle", "create", path, `^${prerequisiteRevision}`, sourceRef]);
    bundleHead(path, { sourceRef, sourceRevision });
    const bundle = readFileSync(path);
    const parts: Part[] = [];
    for (let offset = 0; offset < bundle.length; offset += partBytes) {
      const part = bundle.subarray(offset, offset + partBytes);
      parts.push({ sha256: await saveHostedSource(part), bytes: part.length });
    }
    const checkpoint: Checkpoint = { version: 1, createdAtUtc: new Date().toISOString(), sourceRevision,
      prerequisiteRevision, sourceRef, bundle: { sha256: sha256(bundle), bytes: bundle.length }, parts };
    const payload = Buffer.from(JSON.stringify(checkpoint, null, 2) + "\n");
    const manifestSha256 = await saveHostedSource(payload);
    writeFileSync(receiptPath, JSON.stringify({ manifestSha256, checkpoint }, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify({ manifestSha256, sourceRevision, bundleBytes: bundle.length, parts: parts.length }, null, 2));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function restore(manifestSha256: string, destination: string) {
  assert.match(manifestSha256, digestPattern);
  const checkpoint = JSON.parse((await loadHostedSource(manifestSha256)).toString("utf8")) as Checkpoint;
  assert.equal(checkpoint.version, 1);
  assert.match(checkpoint.sourceRevision, commitPattern);
  assert.match(checkpoint.prerequisiteRevision, commitPattern);
  assert.ok(checkpoint.sourceRef.startsWith("refs/heads/"));
  assert.match(checkpoint.bundle.sha256, digestPattern);
  assert.ok(checkpoint.parts.length);
  const parts: Buffer[] = [];
  for (const [index, entry] of checkpoint.parts.entries()) {
    assert.match(entry.sha256, digestPattern);
    assert.ok(Number.isInteger(entry.bytes) && entry.bytes > 0 && entry.bytes <= partBytes);
    if (index < checkpoint.parts.length - 1) assert.equal(entry.bytes, partBytes);
    const part = await loadHostedSource(entry.sha256);
    assert.equal(part.length, entry.bytes);
    parts.push(part);
  }
  const bundle = Buffer.concat(parts);
  assert.equal(bundle.length, checkpoint.bundle.bytes);
  assert.equal(sha256(bundle), checkpoint.bundle.sha256);
  const temp = mkdtempSync(join(tmpdir(), "amber-source-bundle-restore-"));
  try {
    const path = join(temp, "source.bundle");
    writeFileSync(path, bundle, { flag: "wx" });
    bundleHead(path, checkpoint);
    writeFileSync(destination, bundle, { flag: "wx" });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ manifestSha256, bundleSha256: checkpoint.bundle.sha256, sourceRevision: checkpoint.sourceRevision,
    prerequisiteRevision: checkpoint.prerequisiteRevision, bundlePath: resolve(destination) }, null, 2));
}

const { positionals } = parseArgs({ allowPositionals: true });
const [action, first, second, third] = positionals;
if (action === "save" && positionals.length === 4) {
  await save(first, second, third);
} else if (action === "restore" && positionals.length === 3) {
  await restore(first, second);
} else {
  throw new Error("Usage: source-checkpoint save <prerequisite-commit> <branch-ref> <receipt-path> or source-checkpoint restore <manifest-sha256> <bundle-path>");
}
