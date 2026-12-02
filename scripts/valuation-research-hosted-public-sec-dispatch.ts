import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { currentCheckpoints, type CheckpointReceipt } from "./valuation-research-checkpoint.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { InvalidStoredResearchEvidence } from "./valuation-research-evidence-error.ts";
import { restoreHostedPublicHoldingInput } from "./valuation-research-hosted-holding-input.ts";
import { publicSecMaturedWindows } from "./valuation-research-hosted-public-sec-clock.ts";
import { collectHostedPublicSec, publicSecIssuersPerAttempt } from "./valuation-research-hosted-public-sec.ts";
import { scorePublicCheckpointReplay } from "./valuation-research-public-checkpoint-replay.ts";
import { listHostedPublicCheckpointSeries, restoreHostedPublicCheckpoints } from "./valuation-research-public-checkpoint-store.ts";
import { listHostedPublicCaptureQuarters, publicCaptureHead, verifyPublicCaptureAccess } from "./valuation-research-public-capture-store.ts";
import { verifyHostedPublicPreparationAccess } from "./valuation-research-public-preparation-store.ts";
import { mergePublicEntryAttempts, readPublicShadowEntryAttempts } from "./valuation-research-public-shadow-entry-merge.ts";
import { calendarFrom, loadFormation } from "./valuation-research-public-shadow-review.ts";
import { unfinishedOperatingTargets, type Edgardownload } from "./valuation-research-sec-checkpoints.ts";
import { beginHostedSecAttempt, finishHostedSecAttempt, listHostedSecAttempts, orderDueSecAttempts, orderDueSecIssuers,
  verifyHostedSecAttemptAccess, withHostedSecAttemptLock, type SecAttemptTask, type SecAttemptStart } from "./valuation-research-sec-attempt-store.ts";

const calendarFile = "research/valuation/prospective-calendar.json";
const registrationFile = "research/valuation/prospective-registration.json";
const issuerPolicy = { minimumRetryMs: 12 * 60 * 60 * 1000, maximumDailyAttempts: 1, maximumIssuers: publicSecIssuersPerAttempt };
const taskPolicy = { minimumRetryMs: 0, maximumDailyAttempts: 24 };
type Schedule = ReturnType<typeof calendarFrom>;
type Operations = {
  now?: number; schedule?: Schedule; publicQuarters?: typeof listHostedPublicCaptureQuarters;
  head?: typeof publicCaptureHead; restore?: typeof restoreHostedPublicHoldingInput; download?: Edgardownload;
};
type Candidate = { task: SecAttemptTask; issuers: string[]; archive: string; captureSha256: string };
type Coverage = NonNullable<Parameters<typeof collectHostedPublicSec>[0]["onObservation"]> extends (value: infer T) => void ? T : never;
type CohortIssue = { quarter: string; issue: "invalid-capture" | "invalid-formation" | "invalid-checkpoint" };
class InvalidCohortEvidence extends Error {
  readonly issue: CohortIssue["issue"];
  constructor(issue: CohortIssue["issue"]) {
    super(issue);
    this.issue = issue;
  }
}

function rejectInvalidEvidence(error: unknown, issue: CohortIssue["issue"], root: string): never {
  const failure = error as NodeJS.ErrnoException;
  const missingLocalMember = failure?.code === "ENOENT" && typeof failure.path === "string" && failure.path.startsWith(root + "/");
  if (error instanceof InvalidStoredResearchEvidence || error instanceof assert.AssertionError || error instanceof SyntaxError || missingLocalMember ||
      failure?.code === "Z_DATA_ERROR" || failure?.code === "Z_BUF_ERROR") {
    throw new InvalidCohortEvidence(issue);
  }
  throw error;
}

function windows(schedule: Schedule, now: number) {
  const { schedule: registered } = JSON.parse(readFileSync(registrationFile, "utf8")) as {
    schedule: { firstFormationClose: string; fundamentalHorizonsYears: number[] };
  };
  return publicSecMaturedWindows(schedule.calendar, registered.firstFormationClose, registered.fundamentalHorizonsYears, now);
}

async function inspectQuarter(root: string, quarter: string, schedule: Schedule, now: number, ops: Operations) {
  const head = await (ops.head ?? publicCaptureHead)(quarter);
  let restored: Awaited<ReturnType<typeof restoreHostedPublicHoldingInput>>;
  try {
    assert.ok(head && head.kind === "entry", "A registered public cohort is missing its entry capture.");
    restored = await (ops.restore ?? restoreHostedPublicHoldingInput)(root, quarter);
    assert.ok(restored.status === "restored" && restored.sha256 === head.sha256,
      "The public entry capture is missing or changed; retry with verified evidence.");
  } catch (error) { rejectInvalidEvidence(error, "invalid-capture", root); }
  assert.ok(head && restored.status === "restored");
  const archive = restored.path;
  let formation: ReturnType<typeof loadFormation>;
  let decisionSha256: string;
  let entrySha256: string;
  try {
    const decisionBytes = readFileSync(join(archive, "decision/steps/forecast/decision-forecast-ledger.json"));
    decisionSha256 = sha256(decisionBytes);
    const attempts = readPublicShadowEntryAttempts(join(archive, "entry"), decisionSha256);
    assert.ok(attempts.length, "The public entry capture has no reconciled execution evidence.");
    const entryBytes = Buffer.from(encode(mergePublicEntryAttempts(attempts)));
    entrySha256 = sha256(entryBytes);
    const entryDir = join(archive, "entry/reconciled");
    mkdirSync(entryDir, { recursive: true, mode: 0o700 });
    const entryPath = join(entryDir, entrySha256 + ".json");
    if (existsSync(entryPath)) assert.deepEqual(readFileSync(entryPath), entryBytes, "Reconciled entry changed.");
    else writeFileSync(entryPath, entryBytes, { flag: "wx", mode: 0o600 });
    formation = loadFormation(archive, entrySha256, schedule.calendar, entryBytes);
    assert.equal(formation.quarter.id, `public-shadow-${quarter}`);
    assert.equal(formation.decisionManifestSha256, decisionSha256);
  } catch (error) { rejectInvalidEvidence(error, "invalid-formation", root); }
  const candidates: Candidate[] = [];
  try {
    const remote = await listHostedPublicCheckpointSeries(quarter);
    for (const { horizon, closeAt } of windows(schedule, now).filter((row) => row.quarter === quarter)) {
      const series = remote.filter((row) => row.entrySha256 === entrySha256 && row.horizon === horizon);
      assert.ok(series.length <= 1, "The public checkpoint series has multiple heads.");
      if (series.length) {
        const result = await restoreHostedPublicCheckpoints(quarter, archive, entrySha256, horizon, formation, schedule, scorePublicCheckpointReplay);
        assert.ok(result.status === "restored" && result.evidenceSha256 === series[0].evidenceSha256,
          "The public checkpoint changed during restore.");
      }
      const directory = join(archive, "checkpoints", entrySha256, String(horizon));
      let prior: CheckpointReceipt | undefined;
      try {
        const files = readdirSync(directory).filter((name) => /^after-(?:root|[a-f0-9]{64})\.json$/.test(name));
        const receipts = files.map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as CheckpointReceipt);
        prior = currentCheckpoints(receipts).get(horizon);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      assert.equal(prior?.evidenceSha256 ?? null, series[0]?.evidenceSha256 ?? null, "The verified checkpoint head is missing.");
      const issuers = [...new Set(unfinishedOperatingTargets(formation.forecasts, prior).map(({ issuerId }) => issuerId))];
      if (!issuers.length) continue;
      candidates.push({ archive, captureSha256: head.sha256, issuers,
        task: { series: "public", quarter, entrySha256, decisionSha256, horizon, maturedAt: closeAt } });
    }
  } catch (error) { rejectInvalidEvidence(error, "invalid-checkpoint", root); }
  return candidates;
}

async function scan(root: string, schedule: Schedule, now: number, ops: Operations) {
  const matured = windows(schedule, now);
  if (!matured.length) return { matured, candidates: [] as Candidate[], missingEntryQuarters: [] as string[], cohortIssues: [] as CohortIssue[] };
  const available = new Set(await (ops.publicQuarters ?? listHostedPublicCaptureQuarters)("entry"));
  const quarters = [...new Set(matured.map(({ quarter }) => quarter))];
  const candidates: Candidate[] = [];
  const cohortIssues: CohortIssue[] = [];
  for (const quarter of quarters) {
    if (!available.has(quarter)) continue;
    try { candidates.push(...await inspectQuarter(root, quarter, schedule, now, ops)); }
    catch (error) {
      if (!(error instanceof InvalidCohortEvidence)) throw error;
      cohortIssues.push({ quarter, issue: error.issue });
    }
  }
  return { matured, candidates, missingEntryQuarters: quarters.filter((quarter) => !available.has(quarter)), cohortIssues };
}

/** Fair selection is independent of capture collection and does not issue source requests. */
export function selectPublicSecWork<T extends { task: SecAttemptTask; issuers: string[] }>(
  candidates: readonly T[], starts: readonly SecAttemptStart[], now: number,
) {
  const tasks = orderDueSecAttempts(candidates.map(({ task }) => task), starts, now, taskPolicy);
  return tasks.flatMap((task) => {
    const candidate = candidates.find((item) => item.task === task)!;
    const issuers = orderDueSecIssuers(task, candidate.issuers, starts, now, issuerPolicy);
    return issuers.length ? [{ candidate, issuers }] : [];
  });
}

async function verifyCheckpointAccess() {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for hosted checkpoint verification.");
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000, query_timeout: 30_000 });
  try {
    await client.connect();
    const row = (await client.query<{ r: boolean; w: boolean }>(`select
      has_table_privilege(current_user,to_regclass('public.valuation_research_public_checkpoints'),'SELECT') as r,
      has_table_privilege(current_user,to_regclass('public.valuation_research_public_checkpoints'),'INSERT') as w`)).rows[0];
    assert.ok(row?.r && row.w, "Hosted public checkpoint read/write access is unavailable.");
  } finally { await client.end(); }
}

export async function verifyHostedPublicSec() {
  await Promise.all([verifyHostedSecAttemptAccess(), verifyCheckpointAccess(), verifyPublicCaptureAccess(), verifyHostedPublicPreparationAccess()]);
  return { status: "verified" as const };
}

export async function planHostedPublicSec(ops: Operations = {}) {
  const now = ops.now ?? Date.now(), schedule = ops.schedule ?? calendarFrom(calendarFile);
  const root = mkdtempSync(join(tmpdir(), "amber-public-sec-plan-"));
  try {
    const { matured, candidates, missingEntryQuarters, cohortIssues } = await scan(root, schedule, now, ops);
    if (!matured.length) return { status: "waiting-for-public-sec-work" as const, matured: 0, pending: 0 };
    const starts = candidates.length ? (await listHostedSecAttempts()).map(({ start }) => start) : [];
    const pending = selectPublicSecWork(candidates, starts, now);
    const status = pending.length ? "ready" as const : cohortIssues.length ? "public-sec-cohort-evidence-invalid" as const : missingEntryQuarters.length
      ? "public-sec-entry-evidence-incomplete" as const : "waiting-for-public-sec-work" as const;
    return { status, matured: matured.length, pending: pending.length,
      ...(missingEntryQuarters.length ? { missingEntryQuarters } : {}), ...(cohortIssues.length ? { cohortIssues } : {}) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export async function dispatchHostedPublicSec(ops: Operations = {}) {
  const now = ops.now ?? Date.now(), schedule = ops.schedule ?? calendarFrom(calendarFile);
  if (!windows(schedule, now).length) return { status: "waiting-for-public-sec-work" as const };
  const locked = await withHostedSecAttemptLock(async () => {
    const root = mkdtempSync(join(tmpdir(), "amber-public-sec-tick-"));
    try {
      const { candidates, missingEntryQuarters, cohortIssues } = await scan(root, schedule, now, ops);
      const issues = { ...(missingEntryQuarters.length ? { missingEntryQuarters } : {}), ...(cohortIssues.length ? { cohortIssues } : {}) };
      const starts = candidates.length ? (await listHostedSecAttempts()).map(({ start }) => start) : [];
      const pending = selectPublicSecWork(candidates, starts, now);
      for (const { candidate, issuers } of pending) {
        const { task } = candidate;
        const scope = { series: task.series, quarter: task.quarter, entrySha256: task.entrySha256,
          decisionSha256: task.decisionSha256, horizon: task.horizon };
        const start = await beginHostedSecAttempt(scope, issuers);
        let observed: Coverage | undefined;
        const verifyCurrentCapture = async () => {
          const head = await (ops.head ?? publicCaptureHead)(task.quarter);
          assert.ok(head?.kind === "entry" && head.sha256 === candidate.captureSha256,
            "The hosted public capture changed during SEC collection.");
        };
        const retained = (coverage: Coverage | undefined) => coverage ? {
          securitiesRequested: coverage.securitiesRequested, securitiesAdded: coverage.securitiesAdded,
          issuerStatuses: coverage.issuerStatuses, observationBytes: coverage.observation,
          sources: new Map(coverage.sources.map(({ sha256: hash, path }) => [hash, readFileSync(path)])),
        } : { securitiesRequested: 0, securitiesAdded: 0, issuerStatuses: {} };
        let result: Awaited<ReturnType<typeof collectHostedPublicSec>>;
        try {
          result = await collectHostedPublicSec({ quarter: task.quarter, archive: candidate.archive,
            entrySha256: task.entrySha256, horizon: task.horizon, schedule, observedAt: Date.now(),
            issuerIds: start.issuerIds, verifyCurrentCapture, ...(ops.download ? { download: ops.download } : {}),
            onObservation: (coverage) => { observed = coverage; } });
        } catch (error) {
          await finishHostedSecAttempt(start, { status: "failed", ...retained(observed) });
          throw error;
        }
        const finished = await finishHostedSecAttempt(start, { status: result.status, ...retained(observed),
          ...(result.status === "checkpoint-appended" ? { checkpointEvidenceSha256: result.evidenceSha256 } : {}) });
        return { status: finished.status, quarter: task.quarter, horizon: task.horizon, issuerCount: issuers.length,
          securitiesRequested: finished.securitiesRequested, securitiesAdded: finished.securitiesAdded, ...issues };
      }
      if (cohortIssues.length) return { status: "public-sec-cohort-evidence-invalid" as const, ...issues };
      if (missingEntryQuarters.length) return { status: "public-sec-entry-evidence-incomplete" as const, ...issues };
      return { status: "waiting-for-public-sec-work" as const };
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  return locked.acquired ? locked.result : { status: "public-sec-writer-running" as const };
}

if (import.meta.main) {
  const [command, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && (command === "verify" || command === "plan" || command === "tick"), "Use verify, plan, or tick.");
  try {
    const result = command === "verify" ? await verifyHostedPublicSec() :
      command === "plan" ? await planHostedPublicSec() : await dispatchHostedPublicSec();
    console.log(JSON.stringify(result));
    if (command === "tick" && (result.status === "public-sec-entry-evidence-incomplete" ||
        result.status === "public-sec-cohort-evidence-invalid")) process.exitCode = 1;
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted public SEC operation failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted public SEC operation failed.");
    process.exitCode = 1;
  }
}
