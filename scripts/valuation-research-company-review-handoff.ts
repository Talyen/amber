/** Move the current custody, confirmation records and resumable captures to another runner. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readCompanyConfirmation } from "./valuation-research-company-confirmation.ts";
import { partialMarketCheckpointFile, resumeMarketCheckpoint } from "./valuation-research-company-market-checkpoint.ts";
import { outcomeCohorts, outcomeScope } from "./valuation-research-company-outcome-cohorts.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { loadHostedSource, saveHostedSource } from "./valuation-research-hosted-source.ts";
import { custody } from "./valuation-research-seven-year-readiness.ts";

const historyPath = fileURLToPath(new URL("../research/valuation/history.json", import.meta.url));
const digest = /^[a-f0-9]{64}$/;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
type CohortState = { opening?: string; firstScore?: string; checkpoint?: string; partial?: string };
type ReviewHandoff = { kind: "company-review-handoff"; version: 1; historySha256: string;
  ledgerSha256: string; ledger: string; cohorts: Record<string, CohortState> };

function optionalFile(path: string) {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function decoded(data: string) {
  const raw = Buffer.from(data, "base64");
  assert.ok(raw.length && raw.toString("base64") === data, "Invalid handoff file bytes.");
  return raw;
}

function checkedHandoff(raw: Buffer, history: Buffer) {
  const handoff = JSON.parse(raw.toString("utf8")) as ReviewHandoff;
  assert.equal(handoff.kind, "company-review-handoff");
  assert.equal(handoff.version, 1);
  assert.equal(handoff.historySha256, sha256(history), "Use a handoff made against the current reservation history.");
  const ledger = decoded(handoff.ledger);
  assert.equal(handoff.ledgerSha256, sha256(ledger));
  const listed = new Map<string, { state: CohortState; checkpoint?: string }>();
  for (const [cohort, state] of Object.entries(handoff.cohorts)) {
    assert.ok(outcomeCohorts.some(registered => registered === cohort), "Unknown company confirmation cohort.");
    const { identity, closeAt } = outcomeScope(cohort, false);
    assert.ok(Date.now() > Date.parse(closeAt), "A company handoff contains evidence before the registered close.");
    assert.ok(state.opening, "A capture handoff must retain its confirmation opening.");
    const opening = decoded(state.opening);
    readCompanyConfirmation(opening, cohort);
    if (state.firstScore) {
      const score = JSON.parse(decoded(state.firstScore).toString("utf8")) as { openingSha256: string; receiptSha256: string };
      assert.equal(score.openingSha256, sha256(opening));
      assert.match(score.receiptSha256, digest);
    }
    assert.ok(!state.checkpoint || !state.partial, "Choose one capture checkpoint per cohort.");
    let checkpoint = state.partial;
    if (state.checkpoint) {
      const record = JSON.parse(decoded(state.checkpoint).toString("utf8")) as {
        identity: typeof identity; checkpoint: string; earnings: { pending?: number; error?: string };
      };
      assert.deepEqual(record.identity, identity);
      assert.ok(record.earnings && (typeof record.earnings.error === "string"
        || (Number.isSafeInteger(record.earnings.pending) && record.earnings.pending! >= 0)));
      checkpoint = record.checkpoint;
    }
    if (checkpoint !== undefined) assert.match(checkpoint, digest);
    listed.set(cohort, { state, checkpoint });
  }
  const ledgerJson = JSON.parse(ledger.toString("utf8")) as Parameters<typeof custody>[1];
  const historyJson = JSON.parse(history.toString("utf8")) as Parameters<typeof custody>[0];
  for (const cohort of outcomeCohorts) {
    const { identity } = outcomeScope(cohort, false);
    custody(historyJson, ledgerJson, { from: identity.formation, through: identity.terminal });
  }
  return { handoff, ledger, listed };
}

export function makeCompanyReviewHandoff(authoritative: string, captures: string) {
  const history = readFileSync(historyPath);
  const ledgerPath = join(authoritative, "ledger.json");
  const ledger = readFileSync(ledgerPath);
  const cohorts: Record<string, CohortState> = {};
  for (const cohort of outcomeCohorts) {
    const confirmation = join(authoritative, "company-confirmations", cohort);
    const capture = join(captures, cohort);
    const opening = optionalFile(join(confirmation, "opening.json"));
    const firstScore = optionalFile(join(confirmation, "first-score.json"));
    const checkpoint = optionalFile(join(capture, "checkpoint.json"));
    const partial = checkpoint ? undefined : optionalFile(join(capture, partialMarketCheckpointFile));
    if (opening || firstScore || checkpoint || partial) {
      cohorts[cohort] = { opening: opening?.toString("base64"), firstScore: firstScore?.toString("base64"),
        checkpoint: checkpoint?.toString("base64"), partial: partial?.toString("utf8").trim() };
    }
  }
  const raw = encode({ kind: "company-review-handoff", version: 1, historySha256: sha256(history),
    ledgerSha256: sha256(ledger), ledger: ledger.toString("base64"), cohorts } satisfies ReviewHandoff);
  checkedHandoff(raw, history);
  assert.deepEqual(readFileSync(ledgerPath), ledger, "The authoritative ledger changed during handoff.");
  assert.deepEqual(readFileSync(historyPath), history, "The reservation history changed during handoff.");
  return raw;
}

export async function restoreCompanyReviewHandoff(archiveSha256: string, expectedLedgerSha256: string, newRun: string) {
  const history = readFileSync(historyPath);
  const { handoff, ledger, listed } = checkedHandoff(await loadHostedSource(archiveSha256), history);
  assert.equal(handoff.ledgerSha256, expectedLedgerSha256, "The handoff has a different ledger than the one approved for this run.");
  const run = resolve(newRun);
  mkdirSync(run, { mode: 0o700 });
  const authoritative = join(run, "authoritative");
  const captures = join(run, "captures");
  const write = (file: string, bytes: Buffer) => writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
  try {
    mkdirSync(authoritative, { mode: 0o700 });
    mkdirSync(captures, { mode: 0o700 });
    write(join(authoritative, "ledger.json"), ledger);
    for (const [cohort, { state, checkpoint }] of listed) {
      const confirmation = join(authoritative, "company-confirmations", cohort);
      mkdirSync(confirmation, { recursive: true, mode: 0o700 });
      write(join(confirmation, "opening.json"), decoded(state.opening!));
      if (state.firstScore) write(join(confirmation, "first-score.json"), decoded(state.firstScore));
      if (checkpoint) await resumeMarketCheckpoint(cohort, checkpoint, captures);
      if (state.checkpoint) write(join(captures, cohort, "checkpoint.json"), decoded(state.checkpoint));
    }
    assert.deepEqual(readFileSync(historyPath), history, "The reservation history changed during handoff.");
    return { archiveSha256, ledgerSha256: handoff.ledgerSha256, authoritative, captures, cohorts: [...listed.keys()] };
  } catch (error) {
    rmSync(run, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, first, second, third, ...extra] = process.argv.slice(2);
  assert.ok(first && second && extra.length === 0 && ((action === "save" && !third) || (action === "restore" && third)),
    "Use save <authoritative-store> <capture-root> or restore <handoff-sha256> <approved-ledger-sha256> <new-run-directory>.");
  if (action === "save") {
    const raw = makeCompanyReviewHandoff(first, second);
    const archiveSha256 = await saveHostedSource(raw);
    const { ledgerSha256, cohorts } = JSON.parse(raw.toString("utf8")) as ReviewHandoff;
    console.log(JSON.stringify({ archiveSha256, ledgerSha256, cohorts: Object.keys(cohorts) }, null, 2));
  } else {
    console.log(JSON.stringify(await restoreCompanyReviewHandoff(first, second, third), null, 2));
  }
}
