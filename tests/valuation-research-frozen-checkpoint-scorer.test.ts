import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { scoreProspectiveCheckpoint } from "../scripts/valuation-research-checkpoint.ts";
import { captureProductCheckpointScorer, withFrozenProductCheckpointScorer } from "../scripts/valuation-research-frozen-checkpoint-scorer.ts";
import { encode, sha256 } from "../scripts/valuation-research-hash.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";

test("frozen product checkpoint scorer replays after the current source changes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-frozen-scorer-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const frozen = captureProductCheckpointScorer();
  assert.equal(sha256(frozen.bytes), frozen.sha256);
  const envelope = JSON.parse(frozen.bytes.toString("utf8"));
  assert.deepEqual(envelope.externalDependencies, []);
  assert.ok(envelope.builtins.includes("node:crypto"));
  assert.ok(!Object.hasOwn(envelope.files, "scripts/valuation-research-prospective.ts"));
  assert.equal(envelope.runtime, process.version);
  for (const name of Object.keys(envelope.files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    cpSync(name, join(root, name));
  }
  const source = join(root, envelope.entry);
  const before = readFileSync(source, "utf8");
  const token = "horizon, dates, observedAt: evidence.observedAt";
  assert.ok(before.includes(token));
  writeFileSync(source, before.replace(token, `scorerChangeMarker: "new-current-version", ${token}`));
  const changedBundle = captureProductCheckpointScorer(root);
  assert.notEqual(changedBundle.sha256, frozen.sha256);

  const fixture = JSON.parse(gunzipSync(readFileSync("tests/fixtures/public-checkpoint-replay-3.json.gz")).toString("utf8"));
  const calendar = new ResearchCalendar(fixture.calendar.sessions, fixture.calendar.from, fixture.calendar.through);
  const quarter = prospectiveQuarter(readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8"))), "2026q4");
  const findRetainedRaw = (hash: string) => { assert.ok(fixture.objects[hash]); return Buffer.from(fixture.objects[hash], "base64"); };
  const input = { ...fixture.input, quarter, calendar, directory: root, retainRaw: sha256, findRetainedRaw };
  const original = scoreProspectiveCheckpoint(input);
  const current = await import(pathToFileURL(source).href);
  assert.equal(current.scoreProspectiveCheckpoint(input).scorerChangeMarker, "new-current-version");
  const replay = await withFrozenProductCheckpointScorer(frozen.bytes, async (scorer) => scorer.scoreProspectiveCheckpoint(input));
  assert.deepEqual(replay, original);
  assert.ok(!Object.hasOwn(replay, "scorerChangeMarker"));

  const differentNode = Buffer.from(encode({ ...envelope, runtime: "v0.0.0" }));
  await assert.rejects(withFrozenProductCheckpointScorer(differentNode, async () => null), /manifest or Node runtime/);
  const changedDigest = Buffer.from(encode({ ...envelope, archiveSha256: "0".repeat(64) }));
  await assert.rejects(withFrozenProductCheckpointScorer(changedDigest, async () => null), /archive digest changed/);
  writeFileSync(source, `import x from "unarchived-package";\n${before}`);
  assert.throws(() => captureProductCheckpointScorer(root), /unbundled external dependency/);
  writeFileSync(source, `import { createRequire } from "node:module";\n${before}`);
  assert.throws(() => captureProductCheckpointScorer(root), /dynamic-loading Node builtin/);
});
