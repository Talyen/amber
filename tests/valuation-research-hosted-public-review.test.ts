import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runHostedPublicQuarterlyReview } from "../scripts/valuation-research-hosted-public-review.ts";
import { validateHostedQuarterlyReview } from "../scripts/valuation-research-public-review-store.ts";

test("a hosted runner catches a missing freeze and does not republish unchanged review evidence", async () => {
  let stored: Buffer | undefined;
  let verified = 0;
  let checkpointPresent = false;
  const checkedQuarters: string[] = [];

  const operations = {
    head: async () => null,
    checkpointSeries: async (quarter: string) => {
      checkedQuarters.push(quarter);
      return checkpointPresent && quarter === "2026q4"
        ? [{ entrySha256: "a".repeat(64), horizon: 1 as const, evidenceSha256: "b".repeat(64) }] : [];
    },
    verify: async () => { verified++; },
    reviews: async (root: string, quarter: string) => {
      if (!stored) return { status: "missing" as const, quarter };
      const directory = join(root, "public-shadow-quarterly-reviews");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, quarter + ".json"), stored);
      return { status: "restored" as const, quarter, revisions: 0,
        sha256: validateHostedQuarterlyReview(quarter, stored).sha256,
        hostedInputsSha256: JSON.parse(stored.toString("utf8")).hostedInputsSha256 };
    },
    save: async (quarter: string, bytes: Buffer) => {
      assert.equal(stored, undefined);
      stored = bytes;
      return { ...validateHostedQuarterlyReview(quarter, bytes), status: "stored" as const };
    },
  };
  assert.equal((await runHostedPublicQuarterlyReview(true, Date.parse("2026-12-10T15:00:00Z"), operations)).quarter, null);
  assert.equal(verified, 1);
  assert.deepEqual(checkedQuarters, ["2026q4"]);
  assert.equal((await runHostedPublicQuarterlyReview(false, Date.parse("2027-01-04T12:00:00Z"), operations)).status,
    "waiting-for-quarterly-review");
  assert.equal(stored, undefined);
  const first = await runHostedPublicQuarterlyReview(false, Date.parse("2027-01-11T15:00:00Z"), operations);
  assert.equal(first.status, "quarterly-review-archived");
  assert.equal(first.quarter, "2026q4");
  assert.ok(stored);
  const report = JSON.parse((stored as Buffer).toString("utf8"));
  assert.equal(report.formations[0].status, "missing-freeze");
  assert.equal((await runHostedPublicQuarterlyReview(false, Date.parse("2027-01-12T15:00:00Z"), operations)).status,
    "quarterly-review-current");
  checkpointPresent = true;
  await assert.rejects(runHostedPublicQuarterlyReview(false, Date.parse("2027-01-12T15:00:00Z"), operations), /captured entry/);

});

