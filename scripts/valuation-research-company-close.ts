/** Capture one cleared cohort in a persistent directory before its batch review scores it. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { outcomeScope, type OutcomeIdentity } from "./valuation-research-company-outcome-cohorts.ts";
import { partialMarketCheckpointFile, saveMarketCheckpoint, type MarketCheckpointRevision }
  from "./valuation-research-company-market-checkpoint.ts";

type MarketCapture = {
  funds: { ready: boolean; pending: string[] };
  market: { corporateActionHeadlinesPendingThrough: string | null };
};
type EarningsCapture = { expected: number; captured: number; pending: Record<string, string> };
type EarningsStatus = { expected: number; captured: number; pending: number } | { error: string };
type Checkpoint = { identity: OutcomeIdentity; checkpoint: string; earnings: EarningsStatus };
type Collector = {
  market(cohort: string, directory: string): Promise<MarketCapture>;
  earnings(cohort: string, directory: string): Promise<EarningsCapture>;
  archive(cohort: string, directory: string, prior?: MarketCheckpointRevision): Promise<{ identity: OutcomeIdentity; manifestSha256: string }>;
};

const root = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);

async function capture<T>(cohort: string, action: "--capture-market" | "--capture-earnings", directory: string) {
  const { stdout } = await exec(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
    "--experimental-strip-types", join(root, "scripts", "valuation-research-company-outcomes.ts"), cohort, action, directory],
  { cwd: root, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout) as T;
}

const collector: Collector = {
  market: (cohort, directory) => capture<MarketCapture>(cohort, "--capture-market", directory),
  earnings: (cohort, directory) => capture<EarningsCapture>(cohort, "--capture-earnings", directory),
  archive: (cohort, directory, prior) => saveMarketCheckpoint(cohort, false, directory, prior),
};

function readReference(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function writeReference(directory: string, path: string, data: string) {
  const temporary = mkdtempSync(join(directory, ".checkpoint-"));
  try {
    const file = join(temporary, "reference");
    writeFileSync(file, data, { flag: "wx", mode: 0o600 });
    renameSync(file, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export async function collectOutcomeCheckpoint(parent: string, cohort: string, identity: OutcomeIdentity,
  { sources = collector, archivePending = false }: { sources?: Collector; archivePending?: boolean } = {}) {
  const scope = outcomeScope(cohort, false);
  assert.deepEqual(scope.identity, identity);
  assert.ok(Date.now() > Date.parse(scope.closeAt), "The registered outcome close has not passed.");
  const directory = join(parent, cohort);
  const reference = join(directory, "checkpoint.json");
  const partialReference = join(directory, partialMarketCheckpointFile);
  const data = readReference(reference);
  const archived = data === undefined ? undefined : JSON.parse(data) as Checkpoint;
  let prior: MarketCheckpointRevision | undefined;
  if (archived) {
    assert.deepEqual(archived.identity, identity, "Checkpoint reference belongs to a different outcome.");
    assert.match(archived.checkpoint, /^[a-f0-9]{64}$/);
    if ("pending" in archived.earnings && archived.earnings.pending === 0) return ready(archived, true);
    prior = { digest: archived.checkpoint, kind: "earnings" };
  } else {
    const partial = readReference(partialReference)?.trim();
    if (partial !== undefined) {
      assert.match(partial, /^[a-f0-9]{64}$/);
      prior = { digest: partial, kind: "market" };
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const market = await sources.market(cohort, directory);
    const headlinesPendingThrough = market.market.corporateActionHeadlinesPendingThrough;
    if (!market.funds.ready || headlinesPendingThrough) {
      const waiting = { status: "waiting-for-public-sources" as const,
        pendingFundSources: market.funds.pending, headlinesPendingThrough };
      if (!archivePending) return waiting;
      const saved = await sources.archive(cohort, directory, prior);
      assert.deepEqual(saved.identity, identity);
      assert.match(saved.manifestSha256, /^[a-f0-9]{64}$/);
      if (saved.manifestSha256 !== partial) writeReference(directory, partialReference, saved.manifestSha256 + "\n");
      return { ...waiting, partialCheckpoint: saved.manifestSha256 };
    }
  }

  let earnings: EarningsStatus;
  try {
    const captured = await sources.earnings(cohort, directory);
    const pending = Object.keys(captured.pending).length;
    assert.ok(Number.isSafeInteger(captured.captured) && captured.captured >= 0 && captured.expected > 0 &&
      captured.expected === captured.captured + pending, "Earnings capture counts disagree.");
    if (archived && "expected" in archived.earnings) {
      assert.equal(captured.expected, archived.earnings.expected, "Earnings capture changed the registered issuer universe.");
    }
    earnings = { expected: captured.expected, captured: captured.captured, pending };
  } catch (error) {
    earnings = { error: error instanceof Error ? error.message : String(error) };
  }
  if (archived) {
    const previousCount = "captured" in archived.earnings ? archived.earnings.captured : 0;
    if ("error" in earnings || (earnings.pending > 0 && earnings.captured <= previousCount)) {
      return { ...ready(archived, true), earningsRetry: earnings };
    }
  }
  let saved;
  try {
    saved = await sources.archive(cohort, directory, prior);
  } catch (error) {
    if (!archived) throw error;
    return { ...ready(archived, true), earningsRetry: { error: error instanceof Error ? error.message : String(error) } };
  }
  assert.deepEqual(saved.identity, identity);
  assert.match(saved.manifestSha256, /^[a-f0-9]{64}$/);
  const result: Checkpoint = { identity, checkpoint: saved.manifestSha256, earnings };
  writeReference(directory, reference, JSON.stringify(result, null, 2) + "\n");
  return ready(result, false);
}

function ready({ checkpoint, earnings }: Checkpoint, reused: boolean) {
  return { status: "checkpoint-ready" as const, reused, checkpoint, earnings };
}
