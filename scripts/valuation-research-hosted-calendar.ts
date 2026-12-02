import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { loadHostedSource, saveHostedSource } from "./valuation-research-hosted-source.ts";

export { loadHostedSource as loadHostedCalendarSource, saveHostedSource as saveHostedCalendarSource };

const calendar = "research/valuation/prospective-calendar.json";
const script = "scripts/valuation-research-exchange-calendar.py";
const source = "https://www.nyse.com/trade/hours-calendars";
const limit = 4 * 1024 * 1024;
type Receipt = { schemaVersion: number; source: string; sourceSha256: string; registeredSha256: string;
  status: "current" | "extension-ready"; proposedCalendarSha256: string | null; archive?: string };

/** Replay a captured NYSE publication before retaining it and producing a public-safe receipt. */
export async function publishCalendarWatch(archive: string, registeredFile: string, output: string,
  retain: (raw: Buffer) => Promise<string> = saveHostedSource) {
  const replay = execFileSync("python3", [script, "replay", resolve(registeredFile), resolve(archive)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const receipt = JSON.parse(replay) as Receipt;
  const raw = readFileSync(join(archive, "nyse.html"));
  const registered = readFileSync(registeredFile);
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.source, source);
  assert.equal(receipt.sourceSha256, sha256(raw));
  assert.equal(receipt.registeredSha256, sha256(registered));
  assert.ok(raw.length && raw.length <= limit);
  const proposedFile = join(archive, "proposed-calendar.json");
  const proposal = existsSync(proposedFile) ? readFileSync(proposedFile) : null;
  assert.equal(receipt.status === "extension-ready", proposal !== null);
  assert.equal(receipt.proposedCalendarSha256, proposal ? sha256(proposal) : null);
  assert.equal(await retain(raw), receipt.sourceSha256, "Calendar source custody returned a different digest.");
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const metadata = { ...receipt };
  delete metadata.archive;
  writeFileSync(join(output, "receipt.json"), encode({ ...metadata, retainedAt: new Date().toISOString() }), { flag: "wx" });
  if (proposal) writeFileSync(join(output, "proposed-calendar.json"), proposal, { flag: "wx" });
  return metadata;
}

export async function runHostedCalendarWatch(root: string, output: string) {
  const watched = JSON.parse(execFileSync("python3", [script, "watch", calendar, resolve(root)], { encoding: "utf8" })) as Receipt;
  assert.ok(watched.archive);
  return publishCalendarWatch(watched.archive, calendar, output);
}

if (import.meta.main) {
  const [root, output, ...extra] = process.argv.slice(2);
  assert.ok(root && output && !extra.length, "Use WORKSPACE ARTIFACT_DIRECTORY.");
  try { console.log(JSON.stringify(await runHostedCalendarWatch(root, output))); }
  catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Calendar watch failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Calendar watch failed.");
    process.exitCode = 1;
  }
}
