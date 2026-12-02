import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listProductReviewStages } from "./valuation-research-archive-store.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { listHostedProductReviewEntryPins, verifyHostedProductEntryAccess } from "./valuation-research-product-entry-store.ts";
import { buildHostedProductReview, productQuarterlyReviewWindow } from "./valuation-research-prospective.ts";
import { loadHostedQuarterlyReviewChain, saveHostedQuarterlyReview, verifyHostedQuarterlyReviewAccess } from "./valuation-research-public-review-store.ts";

const reviewSources = [
  "actuals", "archive-store", "benchmark-track", "calendar-custody", "calibration", "checkpoint",
  "engine-archive", "hosted-product-review", "portfolio", "prospective", "prospective-clock", "product-entry",
  "product-entry-reconciliation", "product-entry-store", "time", "wealth",
];

export async function runHostedProductQuarterlyReview(verifyOnly: boolean, now = Date.now()) {
  const window = productQuarterlyReviewWindow(now);
  const { config, latest, quarters } = window;
  if (verifyOnly) {
    await Promise.all([
      verifyHostedQuarterlyReviewAccess("product"),
      verifyHostedProductEntryAccess(),
      listProductReviewStages(latest?.quarter ?? config.quarter.id, now),
    ]);
    return { status: "verified" as const, quarter: latest?.quarter ?? null };
  }
  if (!latest) return { status: "waiting-for-quarterly-review" as const, quarter: null };
  const { quarter, reviewOpensAt, reviewDueAt } = latest;
  const [stages, entryPins, priorReviews] = await Promise.all([
    listProductReviewStages(quarter, now),
    listHostedProductReviewEntryPins(quarter, now),
    loadHostedQuarterlyReviewChain(quarter, "product"),
  ]);
  const inputs = {
    calendarSha256: config.calendarSha256, registrationSha256: config.registrationSha256,
    archives: stages, entries: entryPins, runtime: process.version,
    sources: Object.fromEntries(reviewSources.map((name) => [name, sha256(readFileSync(new URL(
      `./valuation-research-${name}.ts`, import.meta.url)))])),
    reachedCloses: quarters.map((scope) => [scope.id, [1, 3, 5, 7].map((years) => {
      const calendar = config.calendar;
      const close = calendar.coveredAnniversaryClose(years === 1 ? scope.decision.date : scope.entry.date, years)?.closeAt;
      return close !== undefined && Date.parse(close) <= now;
    })]),
  };
  const hostedInputsSha256 = sha256(encode(inputs));
  const prior = priorReviews.at(-1);
  if (prior && JSON.parse(prior.bytes.toString("utf8")).hostedInputsSha256 === hostedInputsSha256) {
    return { status: "quarterly-review-current" as const, quarter, reviewSha256: prior.sha256 };
  }
  const report = await buildHostedProductReview(window, now, stages, entryPins);
  const bytes = Buffer.from(encode({
    schemaVersion: 1, mode: "product-quarterly-review", reviewQuarter: quarter, reviewOpensAt, reviewDueAt,
    afterDeadline: now > Date.parse(reviewDueAt), hostedInputsSha256, calendarSha256: config.calendarSha256,
    calendar: config.calendarBytes.toString("base64"), registration: config.registrationBytes.toString("base64"),
    inputs, supersedes: prior?.sha256, ...report,
  }));
  const { sha256: reviewSha256 } = await saveHostedQuarterlyReview(quarter, bytes, "product");
  return { status: prior ? "quarterly-review-revised" as const : "quarterly-review-archived" as const,
    quarter, reviewSha256, formations: report.formations.length, archiveIssues: report.archiveIssues };
}

if (import.meta.main) {
  const [mode, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && (mode === "verify" || mode === "tick"), "Use verify or tick.");
  try {
    console.log(JSON.stringify(await runHostedProductQuarterlyReview(mode === "verify")));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted product review failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted product review failed.");
    process.exitCode = 1;
  }
}
