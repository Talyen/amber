import assert from "node:assert/strict";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync,
  rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { outcomeScope, type OutcomeIdentity } from "./valuation-research-company-outcome-cohorts.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { withHostedSources } from "./valuation-research-hosted-source.ts";

type SourcePin = { sha256?: string };
type MarketReceipt = { capture?: OutcomeIdentity & { complete: boolean }; sources: Record<string, SourcePin> };
type FundReceipt = Omit<OutcomeIdentity, "horizon"> & { reportDate: string; sources: Record<string, SourcePin> };
type EarningsReceipt = OutcomeIdentity & { sources: Record<string, { url: string; sha256: string }> };
type Part = { sha256: string; bytes: number };
type File = Part & { name: string; parts: Part[] };
type Checkpoint = { version: 1; kind: "company-outcome-market"; cohort: string; rehearsal: boolean;
  identity: OutcomeIdentity; createdAtUtc: string; files: File[] };
export type MarketCheckpointRevision = { digest: string; kind: "market" | "earnings" };
export const partialMarketCheckpointFile = "partial-market-checkpoint.txt";
const marketReceipt = "source-manifest.json";
const fundReceipt = "fund-sources.json";
const earningsReceipt = "earnings-sources.json";
const digestPattern = /^[a-f0-9]{64}$/;
const sourceName = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:json|csv|html?|xml|txt|zip)$/;
const partBytes = 3 * 1024 * 1024;

function readFlat(directory: string, name: string, optional = false) {
  assert.match(name, sourceName);
  let fd;
  try { fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    assert.ok(fstatSync(fd).isFile(), `Expected an ordinary captured file: ${name}`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function pinsFor(s: ReturnType<typeof outcomeScope>, market?: Buffer, funds?: Buffer, earnings?: Buffer) {
  assert.ok(market || funds || earnings, "A capture manifest is required for an evidence checkpoint.");
  const pins = new Map<string, string>();
  const add = (name: string, hash: string) => {
    assert.match(name, sourceName);
    assert.match(hash, digestPattern);
    assert.ok(!pins.has(name) || pins.get(name) === hash, `Conflicting capture evidence: ${name}`);
    pins.set(name, hash);
  };
  const verifyIdentity = (record: Partial<OutcomeIdentity>) => {
    for (const key of ["formation", "terminal", "formationRegistrationSha256"] as const) {
      assert.equal(record[key], s.identity[key], `Captured ${key} differs from the registered outcome.`);
    }
  };
  if (market) {
    const manifest = JSON.parse(market.toString("utf8")) as MarketReceipt;
    assert.ok(manifest.capture, "Use the registered market capture command to create the source manifest.");
    verifyIdentity(manifest.capture);
    assert.equal(manifest.capture.horizon, s.identity.horizon);
    assert.equal(typeof manifest.capture.complete, "boolean");
    add(marketReceipt, sha256(market));
    for (const [name, pin] of Object.entries(manifest.sources)) {
      if (pin.sha256 !== undefined) add(name, pin.sha256);
    }
    if (s.priorIdentity) add(s.priorIdentity.file, s.priorIdentity.sha256);
  }
  if (funds) {
    const manifest = JSON.parse(funds.toString("utf8")) as FundReceipt;
    verifyIdentity(manifest);
    assert.equal(manifest.reportDate, s.outcome.reportDate);
    add(fundReceipt, sha256(funds));
    for (const [name, pin] of Object.entries(manifest.sources)) {
      assert.ok(name === "sp500.csv" || Object.hasOwn(s.outcome.funds, name), `Unexpected terminal fund attachment: ${name}`);
      assert.ok(pin.sha256);
      add(name, pin.sha256);
    }
  }
  if (earnings) {
    const manifest = JSON.parse(earnings.toString("utf8")) as EarningsReceipt;
    verifyIdentity(manifest);
    assert.equal(manifest.horizon, s.identity.horizon);
    add(earningsReceipt, sha256(earnings));
    for (const [cik, evidence] of Object.entries(manifest.sources)) {
      assert.match(cik, /^\d{10}$/);
      assert.equal(evidence.url, `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`);
      add(`company-earnings-${cik}.json`, evidence.sha256);
    }
  }
  return pins;
}

function checkedCheckpoint(raw: Buffer, expected?: { cohort: string; rehearsal: boolean }) {
  const receipt = JSON.parse(raw.toString("utf8")) as Checkpoint;
  assert.equal(receipt.version, 1);
  assert.equal(receipt.kind, "company-outcome-market");
  assert.equal(typeof receipt.rehearsal, "boolean");
  if (expected) {
    assert.equal(receipt.cohort, expected.cohort, "Checkpoint belongs to another cohort.");
    assert.equal(receipt.rehearsal, expected.rehearsal, "Checkpoint belongs to another review mode.");
  }
  const scope = outcomeScope(receipt.cohort, receipt.rehearsal);
  assert.deepEqual(receipt.identity, scope.identity);
  const createdAt = Date.parse(receipt.createdAtUtc);
  assert.ok(createdAt > Date.parse(scope.closeAt) && createdAt <= Date.now());
  assert.ok(Array.isArray(receipt.files) && receipt.files.length > 0);
  assert.equal(new Set(receipt.files.map((entry) => entry.name)).size, receipt.files.length);
  return { receipt, scope };
}

export async function saveMarketCheckpoint(cohort: string, rehearsal: boolean, directory: string, prior?: MarketCheckpointRevision) {
  const s = outcomeScope(cohort, rehearsal);
  assert.ok(Date.now() > Date.parse(s.closeAt), "The registered outcome close has not passed.");
  const market = readFlat(directory, marketReceipt, true), funds = readFlat(directory, fundReceipt, true);
  const earnings = readFlat(directory, earningsReceipt, true);
  const pins = pinsFor(s, market, funds, earnings);
  return withHostedSources(async (store) => {
    const retained = new Map<string, File>();
    const previous = prior ? checkedCheckpoint(await store.load(prior.digest), { cohort, rehearsal }).receipt : undefined;
    const earningsRevision = prior?.kind === "earnings";
    if (earningsRevision) {
      assert.ok(market && funds && earnings, "An earnings revision requires the archived market and fund captures.");
    }
    for (const file of previous?.files ?? []) {
      if (earningsRevision && file.name !== earningsReceipt) {
        assert.equal(pins.get(file.name), file.sha256, `Earnings revision changed archived evidence: ${file.name}`);
      }
      if (pins.get(file.name) === file.sha256) retained.set(file.name, file);
    }
    if (earningsRevision) {
      assert.ok(retained.has(marketReceipt) && retained.has(fundReceipt), "The prior checkpoint lacks market or fund evidence.");
    }
    const files: File[] = [];
    for (const [name, hash] of [...pins].sort(([left], [right]) => left.localeCompare(right))) {
      const file = retained.get(name);
      if (file) {
        files.push(file);
        continue;
      }
      const raw = readFlat(directory, name)!;
      assert.equal(sha256(raw), hash, `Captured attachment differs from its manifest: ${name}`);
      assert.ok(raw.length);
      const parts: Part[] = [];
      for (let offset = 0; offset < raw.length; offset += partBytes) {
        const bytes = raw.subarray(offset, offset + partBytes);
        parts.push({ bytes: bytes.length, sha256: await store.save(bytes) });
      }
      files.push({ name, bytes: raw.length, sha256: hash, parts });
    }
    assert.deepEqual(readFlat(directory, marketReceipt, true), market, "Market capture changed during checkpoint.");
    assert.deepEqual(readFlat(directory, fundReceipt, true), funds, "Fund capture changed during checkpoint.");
    assert.deepEqual(readFlat(directory, earningsReceipt, true), earnings, "Earnings capture changed during checkpoint.");
    if (prior && retained.size === pins.size && retained.size === previous?.files.length) {
      return { manifestSha256: prior.digest, identity: s.identity, files: files.length };
    }
    const receipt: Checkpoint = { version: 1, kind: "company-outcome-market", cohort, rehearsal, identity: s.identity,
      createdAtUtc: new Date().toISOString(), files };
    const manifestSha256 = await store.save(Buffer.from(JSON.stringify(receipt) + "\n"));
    return { manifestSha256, identity: receipt.identity, files: files.length };
  });
}

export async function restoreMarketCheckpoint(manifestSha256: string, parent: string,
  expected?: { cohort: string; rehearsal: boolean }) {
  assert.match(manifestSha256, digestPattern);
  return withHostedSources(async (store) => {
    const { receipt, scope } = checkedCheckpoint(await store.load(manifestSha256), expected);
    const directory = mkdtempSync(join(resolve(parent), "amber-market-"));
    try {
      for (const file of receipt.files) {
        assert.match(file.name, sourceName);
        assert.match(file.sha256, digestPattern);
        assert.ok(Number.isSafeInteger(file.bytes) && file.bytes > 0);
        assert.ok(Array.isArray(file.parts) && file.parts.length);
        assert.equal(file.parts.length, Math.ceil(file.bytes / partBytes));
        const chunks: Buffer[] = [];
        for (const [index, entry] of file.parts.entries()) {
          assert.match(entry.sha256, digestPattern);
          assert.ok(Number.isSafeInteger(entry.bytes) && entry.bytes > 0 && entry.bytes <= partBytes);
          if (index < file.parts.length - 1) assert.equal(entry.bytes, partBytes);
          const data = await store.load(entry.sha256);
          assert.equal(data.length, entry.bytes);
          chunks.push(data);
        }
        const data = Buffer.concat(chunks);
        assert.equal(data.length, file.bytes);
        assert.equal(sha256(data), file.sha256);
        writeFileSync(join(directory, file.name), data, { flag: "wx", mode: 0o600 });
      }
      const expected = pinsFor(scope, readFlat(directory, marketReceipt, true), readFlat(directory, fundReceipt, true),
        readFlat(directory, earningsReceipt, true));
      assert.deepEqual(new Map(receipt.files.map((file) => [file.name, file.sha256])), expected);
      return { manifestSha256, identity: receipt.identity, evidenceDirectory: directory, files: receipt.files.length };
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  });
}

/** Restore a saved capture to a fresh directory for continued collection. */
export async function resumeMarketCheckpoint(cohort: string, manifestSha256: string, parent: string) {
  const { closeAt } = outcomeScope(cohort, false);
  assert.ok(Date.now() > Date.parse(closeAt), "The registered outcome close has not passed.");
  const destination = join(parent, cohort);
  assert.ok(!existsSync(destination), `Capture already exists for ${cohort}. Retry with --collect to use that directory.`);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const restored = await restoreMarketCheckpoint(manifestSha256, parent, { cohort, rehearsal: false });
  try {
    assert.ok(!existsSync(destination), `Capture appeared while restoring ${cohort}. Check that directory before retrying.`);
    writeFileSync(join(restored.evidenceDirectory, partialMarketCheckpointFile), manifestSha256 + "\n",
      { flag: "wx", mode: 0o600 });
    renameSync(restored.evidenceDirectory, destination);
  } finally {
    rmSync(restored.evidenceDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { rehearsal: { type: "boolean" } } });
  const [action, first, second] = positionals;
  if (positionals.length !== 3 || !["save", "restore"].includes(action) || (action === "restore" && values.rehearsal)) {
    throw new Error("Usage: company-market-checkpoint save <cohort> <capture-directory> [--rehearsal] or restore <manifest-sha256> <parent-directory>");
  }
  const result = action === "save" ? await saveMarketCheckpoint(first, values.rehearsal ?? false, resolve(second))
    : await restoreMarketCheckpoint(first, second);
  console.log(JSON.stringify(result, null, 2));
}
