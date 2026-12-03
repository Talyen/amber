import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadOperatingValuationPreview } from "../src/lib/operating-valuation/operating-preview.ts";
import { validatePublishedOperatingBook } from "../src/lib/operating-valuation/company-shadow.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifact = join(root, "src/data/generated/operating-valuation.json");
const loader = join(root, "src/lib/operating-valuation/company-shadow.ts");
const digestLine = /const publishedDigest = "([a-f0-9]{64})";/g;
const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "qualification-sha256": { type: "string" } },
});
assert.equal(positionals.length, 1,
  "Use pnpm valuation:publish-operating-book <qualified-directory> [--qualification-sha256 <trusted-digest>].");
const pin = values["qualification-sha256"];
if (pin !== undefined) assert.match(pin, /^[a-f0-9]{64}$/, "Provide the trusted qualification digest from the refresh.");

const book = loadOperatingValuationPreview(resolve(positionals[0]), join(root, "research/valuation"), pin);
const { formationSession, cutoffUtc, inputSha256, snapshotSha256, benchmarkRate, minimumDiscount, valued } = book;
assert.ok(valued.length > 0, "The qualified packet has no eligible companies.");
const publicBook = { schemaVersion: 1, formationSession, cutoffUtc, inputSha256, snapshotSha256,
  benchmarkRate, minimumDiscount, valued };
validatePublishedOperatingBook(publicBook);
const json = JSON.stringify(publicBook);
const newDigest = digest(json);

const priorJson = readFileSync(artifact, "utf8").trimEnd();
const prior = JSON.parse(priorJson) as { cutoffUtc: string };
const priorSource = readFileSync(loader, "utf8");
const pins = [...priorSource.matchAll(digestLine)];
assert.equal(pins.length, 1, "Could not locate exactly one published snapshot digest.");
assert.equal(pins[0][1], digest(priorJson), "The current snapshot does not match the loader digest.");
const cutoff = Date.parse(cutoffUtc);
const previousCutoff = Date.parse(prior.cutoffUtc);
assert.ok(Number.isFinite(cutoff) && Number.isFinite(previousCutoff) && cutoffUtc.startsWith(formationSession),
  "The snapshot needs a valid formation close.");
assert.ok(cutoff <= Date.now(), "The snapshot formation close is in the future.");

if (newDigest === pins[0][1]) {
  console.log(JSON.stringify({ status: "unchanged", formationSession, cutoffUtc, companies: valued.length, sha256: newDigest }));
} else {
  assert.ok(cutoff > previousCutoff, "The new snapshot must have a later formation close.");
  const updatedSource = priorSource.replace(digestLine, `const publishedDigest = "${newDigest}";`);
  const artifactTemp = `${artifact}.${randomUUID()}.tmp`;
  const loaderTemp = `${loader}.${randomUUID()}.tmp`;
  try {
    writeFileSync(artifactTemp, json + "\n", { flag: "wx" });
    writeFileSync(loaderTemp, updatedSource, { flag: "wx" });
    assert.equal(readFileSync(artifact, "utf8").trimEnd(), priorJson, "The published snapshot changed during preparation.");
    assert.equal(readFileSync(loader, "utf8"), priorSource, "The loader changed during preparation.");
    renameSync(artifactTemp, artifact);
    try {
      renameSync(loaderTemp, loader);
    } catch (error) {
      writeFileSync(artifact, priorJson + "\n");
      throw error;
    }
  } finally {
    rmSync(artifactTemp, { force: true });
    rmSync(loaderTemp, { force: true });
  }
  console.log(JSON.stringify({ status: "published", formationSession, cutoffUtc, companies: valued.length, sha256: newDigest }));
}
