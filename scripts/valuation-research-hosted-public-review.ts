import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { exchangeDate } from "../src/lib/market-price.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { publicHoldingCohortPath } from "./valuation-research-holding-collection.ts";
import { restoreHostedPublicDecisionInput } from "./valuation-research-hosted-holding-input.ts";
import { prospectiveQuarter } from "./valuation-research-prospective-clock.ts";
import { publicCaptureHead } from "./valuation-research-public-capture-store.ts";
import {
  restoreHostedQuarterlyReviews, saveHostedQuarterlyReview, verifyHostedQuarterlyReviewAccess,
} from "./valuation-research-public-review-store.ts";
import {
  calendarFrom, publicShadowQuarterlyReviewPlan, runPublicShadowQuarterlyReview,
} from "./valuation-research-public-shadow-review.ts";

const calendarFile = "research/valuation/prospective-calendar.json";
const policyFile = "research/valuation/prospective-registration.json";
type Operations = {
  head?: typeof publicCaptureHead;
  restore?: typeof restoreHostedPublicDecisionInput;
  reviews?: typeof restoreHostedQuarterlyReviews;
  save?: typeof saveHostedQuarterlyReview;
  verify?: typeof verifyHostedQuarterlyReviewAccess;
  checkpoints?: typeof hasHostedPublicCheckpoints;
};

// This runner cannot yet replay the canonical checkpoint scorer. Do not
// publish or deduplicate a review if any persisted checkpoint needs replay.
export async function hasHostedPublicCheckpoints(quarters: string[]) {
  if (quarters.some((quarter) => !/^[0-9]{4}q[1-4]$/.test(quarter))) throw new Error("Invalid checkpoint quarter.");
  if (!quarters.length) return false;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required to check public checkpoints.");
  const client = new Client({ connectionString, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
  try {
    await client.connect();
    const row = (await client.query<{ present: boolean }>(`select exists (
      select 1 from valuation_research_public_checkpoints where quarter = any($1::text[])
    ) as present`, [quarters])).rows[0];
    if (typeof row?.present !== "boolean") throw new Error("Invalid checkpoint readiness response.");
    return row.present;
  } finally { await client.end(); }
}

function quarterIndex(date: string) {
  const [year, month] = date.split("-").map(Number);
  return year * 4 + Math.floor((month - 1) / 3);
}

export async function runHostedPublicQuarterlyReview(verifyOnly: boolean, now = Date.now(), operations: Operations = {}) {
  if (verifyOnly) await (operations.verify ?? verifyHostedQuarterlyReviewAccess)();
  const schedule = calendarFrom(calendarFile);
  const policyBytes = readFileSync(policyFile);
  const policy = JSON.parse(policyBytes.toString("utf8")) as {
    schedule: { firstFormationClose: string };
  };
  const today = exchangeDate(now);
  assert.ok(today <= schedule.calendar.through, "Extend the registered exchange calendar before reviewing.");
  const first = quarterIndex(exchangeDate(Date.parse(policy.schedule.firstFormationClose)));
  const quarters: string[] = [];
  for (let index = first; index <= quarterIndex(today); index++) {
    const year = Math.floor(index / 4), number = index % 4 + 1;
    const end = new Date(Date.UTC(year, number * 3, 0)).toISOString().slice(0, 10);
    if (end >= schedule.calendar.through) break;
    const scope = prospectiveQuarter(schedule.calendar, `${year}q${number}`);
    if (scope.decision.date <= today) quarters.push(scope.id);
  }

  const root = mkdtempSync(join(tmpdir(), "amber-hosted-quarterly-review-"));
  try {
    for (const quarter of quarters) mkdirSync(publicHoldingCohortPath(root, quarter), { mode: 0o700 });
    const { pending } = publicShadowQuarterlyReviewPlan(root, schedule, now);
    const revisions = new Map<string, Awaited<ReturnType<typeof restoreHostedQuarterlyReviews>>>();
    for (const { quarter, due } of pending) {
      if (due) revisions.set(quarter, await (operations.reviews ?? restoreHostedQuarterlyReviews)(root, quarter));
    }
    const plan = publicShadowQuarterlyReviewPlan(root, schedule, now);
    const target = plan.next ?? plan.latestArchived;
    if (verifyOnly || !target) {
      return { status: verifyOnly ? "verified" as const : "waiting-for-quarterly-review" as const,
        quarter: target?.quarter ?? null, expectedCohorts: quarters.length };
    }

    if (await (operations.checkpoints ?? hasHostedPublicCheckpoints)(quarters)) {
      throw new Error("A public checkpoint requires qualified replay before the quarterly review can continue.");
    }
    const heads = await Promise.all(quarters.map(async (quarter) => ({
      quarter, head: await (operations.head ?? publicCaptureHead)(quarter),
    })));
    const inputs = sha256(encode({
      calendarSha256: schedule.calendarSha256, policySha256: sha256(policyBytes),
      captures: heads.map(({ quarter, head }) => [quarter, head?.sha256 ?? null]),
      reviewCode: ["public-shadow-review", "public-matured-review", "checkpoint", "prospective"].map((name) =>
        sha256(readFileSync(`scripts/valuation-research-${name}.ts`))),
    }));
    if (revisions.get(target.quarter)?.hostedInputsSha256 === inputs) {
      return { status: "quarterly-review-current" as const, quarter: target.quarter };
    }

    for (const { quarter, head } of heads) {
      if (!head || head.kind === "decision-attempt") continue;
      rmdirSync(publicHoldingCohortPath(root, quarter));
      const restored = await (operations.restore ?? restoreHostedPublicDecisionInput)(root, quarter);
      assert.ok(restored.status === "restored" && restored.sha256 === head.sha256,
        "Public capture changed while restoring a review. Retry with the current archive.");
    }
    const result = runPublicShadowQuarterlyReview(root, schedule, now, false, inputs);
    assert.ok(result.status === "quarterly-review-archived" || result.status === "quarterly-review-revised" ||
      result.status === "quarterly-review-current");
    if (result.status === "quarterly-review-current") return { status: result.status, quarter: result.quarter };
    const { sha256: reviewSha256 } = await (operations.save ?? saveHostedQuarterlyReview)(result.quarter, readFileSync(result.path));
    return { status: result.status, quarter: result.quarter, reviewSha256,
      formations: result.formations, archiveIssues: result.archiveIssues };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [command, ...extra] = process.argv.slice(2);
  assert.ok((command === "verify" || command === "tick") && !extra.length, "Use verify or tick.");
  try {
    console.log(JSON.stringify(await runHostedPublicQuarterlyReview(command === "verify")));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted review failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted review failed.");
    process.exitCode = 1;
  }
}
