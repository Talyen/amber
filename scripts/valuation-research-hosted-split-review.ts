import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { listProductReviewStages } from "./valuation-research-archive-store.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { publishHostedPublicCheckpointRevision, withHostedPublicCheckpoint,
  type HostedPublicCheckpointOptions } from "./valuation-research-hosted-public-checkpoint.ts";
import { latestHostedMarketSplitSnapshot } from "./valuation-research-market-split-archive.ts";
import { hostedProductSplitReview, reconcileHostedProductSplitBatch } from "./valuation-research-prospective.ts";
import { verifyReviewedSplitSources, type ReviewedSplitBatch } from "./valuation-research-reviewed-split-evidence.ts";
import { applySplitCoverageBatch, scorePublicCheckpointReplay,
  type CheckpointEvidence } from "./valuation-research-public-checkpoint-replay.ts";
import { listHostedPublicCheckpointSeries } from "./valuation-research-public-checkpoint-store.ts";
import { buildSplitReview, type SplitReviewHorizon } from "./valuation-research-split-review.ts";

const digest = /^[a-f0-9]{64}$/;
type Snapshot = Awaited<ReturnType<typeof latestHostedMarketSplitSnapshot>>;

export async function hostedPublicSplitReview(quarter: string, horizon: SplitReviewHorizon, now: number,
  snapshot: Snapshot, entryHash?: string, options: HostedPublicCheckpointOptions = {}) {
  return withHostedPublicCheckpoint(quarter, horizon, options, async ({ formation, prior }) =>
    buildSplitReview(formation.quarter, horizon, formation.forecasts, prior, now, snapshot), entryHash);
}

export async function reconcileHostedPublicSplits(quarter: string, entryHash: string, path: string, publish: boolean,
  options: HostedPublicCheckpointOptions = {}) {
  assert.match(entryHash, digest);
  const bytes = readFileSync(path), batch = JSON.parse(bytes.toString("utf8")) as ReviewedSplitBatch;
  assert.ok([1, 3, 5].includes(batch.horizon), "Split batches apply to the 1-, 3- or 5-year filing checkpoint.");
  const now = Date.now(), directory = dirname(resolve(path));
  return withHostedPublicCheckpoint(quarter, batch.horizon, options, async (checkpoint) => {
    const { formation, prior, schedule, retainRaw, findRetainedRaw, assertCaptureCurrent } = checkpoint;
    assert.ok(prior, "Collect the first-reported filing checkpoint before reconciling splits.");
    const previous = JSON.parse(findRetainedRaw(prior.evidenceSha256).toString("utf8")) as CheckpointEvidence;
    const evidence = applySplitCoverageBatch(batch, bytes, formation.quarter, prior, previous, directory, now, retainRaw);
    if (!evidence) return { status: "unchanged" as const, quarter, entrySha256: entryHash, evidenceSha256: prior.evidenceSha256 };
    const market = await latestHostedMarketSplitSnapshot(Date.parse(batch.observedAt));
    verifyReviewedSplitSources(batch, directory, formation.forecasts, market);
    const result = scorePublicCheckpointReplay({
      ...formation, calendar: schedule.calendar, evidence, directory, now, prior, retainRaw, findRetainedRaw,
    });
    const reconciled = result.rows.filter(({ securityId, actual }) => batch.rows.some((row) => row.securityId === securityId) &&
      actual?.reported.cashFlowPerFormationShare != null).length;
    const evidenceSha256 = sha256(encode(evidence));
    if (!publish) {
      await assertCaptureCurrent();
      return { status: "verified" as const, quarter, entrySha256: entryHash, evidenceSha256,
        reconciled };
    }
    const stored = await publishHostedPublicCheckpointRevision(quarter, checkpoint, evidence, result, now,
      ["public-checkpoint-replay", "public-paired-wealth", "actuals", "sec-checkpoints", "cash-conversion",
        "calibration", "benchmark-track", "hosted-split-review", "wealth", "time"]);
    return { status: stored.status, quarter, entrySha256: entryHash, evidenceSha256: stored.evidenceSha256,
      reconciled };
  }, entryHash);
}

if (import.meta.main) {
  const [command, series, quarter, target, extra, ...rest] = process.argv.slice(2);
  const now = Date.now();
  try {
    if (command === "check" && !series) {
      const [market] = await Promise.all([
        latestHostedMarketSplitSnapshot(now), listHostedPublicCheckpointSeries("2026q4"), listProductReviewStages("2026q4", now),
      ]);
      console.log(encode({ status: "verified", latestSplitSnapshot: market?.snapshotSha256 ?? null }).trimEnd());
    } else if (command === "review" && (series === "product" || series === "public") && quarter &&
        (target === "1" || target === "3" || target === "5") && !rest.length && (!extra || series === "public" && digest.test(extra))) {
      const years = Number(target) as SplitReviewHorizon;
      const market = await latestHostedMarketSplitSnapshot(now);
      const report = series === "public" ? await hostedPublicSplitReview(quarter, years, now, market, extra)
        : await hostedProductSplitReview(quarter, years, now, market);
      console.log(encode(report).trimEnd());
    } else if (quarter && target && !rest.length && (command === "verify-batch" || command === "publish-batch")) {
      if (series === "public" && extra && digest.test(target)) {
        console.log(encode(await reconcileHostedPublicSplits(quarter, target, extra, command === "publish-batch")).trimEnd());
      } else if (series === "product" && !extra) {
        console.log(encode(await reconcileHostedProductSplitBatch(quarter, target, command === "publish-batch")).trimEnd());
      } else throw new Error("Use verify-batch|publish-batch product QUARTER FILE, or verify-batch|publish-batch public QUARTER ENTRY_SHA FILE.");
    } else throw new Error("Use check, review public|product QUARTER 1|3|5 [PUBLIC_ENTRY_SHA], or a reviewed batch command.");
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted split review failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted split review failed.");
    process.exitCode = 1;
  }
}
