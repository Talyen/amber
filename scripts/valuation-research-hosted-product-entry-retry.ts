import assert from "node:assert/strict";
import { collectTargetedResearchQuotes } from "./valuation-research-close-fallback.ts";
import type { QuoteSecurity } from "./valuation-research-close-chart.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { loadPartialResearchQuotes, researchQuoteRosterDigest } from "./valuation-research-partial-quotes.ts";
import { reconcileProductEntryAttempts } from "./valuation-research-product-entry-reconciliation.ts";
import { createTargetedProductEntryAttempt, unresolvedProductEntryTickers } from "./valuation-research-product-entry-targeted.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";

type ReconcileInput = Parameters<typeof reconcileProductEntryAttempts>[0];
type Collector = typeof collectTargetedResearchQuotes;
type Store = typeof import("./valuation-research-product-entry-store.ts");
type Options = {
  loadHead?: Store["loadHostedProductEntryHead"];
  loadRevision?: Store["loadHostedProductEntryRevision"];
  save?: Store["saveHostedProductEntryRevision"];
  collect?: Collector;
  partials?: typeof loadPartialResearchQuotes;
};

/**
 * Advance the immutable product entry chain only with verified later fills.
 * The caller supplies the original hosted decision, entry and preparation.
 */
export async function retryHostedProductEntry(input: ReconcileInput, calendar: ResearchCalendar,
  roster: readonly QuoteSecurity[], options: Options = {}) {
  const store = await import("./valuation-research-product-entry-store.ts");
  const loadHead = options.loadHead ?? store.loadHostedProductEntryHead;
  const loadRevision = options.loadRevision ?? store.loadHostedProductEntryRevision;
  const save = options.save ?? store.saveHostedProductEntryRevision;
  const now = Date.now();
  let head = await loadHead(input.quarter.id, now);
  if (head) {
    assert.equal(head.receipt.decisionManifestSha256, input.decisionManifestSha256);
    assert.equal(head.receipt.originalEntrySha256, input.originalEntrySha256);
  } else {
    const original = reconcileProductEntryAttempts({ ...input, attempts: [], observedBy: now });
    const forecasts = input.frozenForecasts.toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
    const portfolios = JSON.parse(input.frozenPortfolios.toString("utf8"));
    if (!unresolvedProductEntryTickers(original.receipt, forecasts, portfolios).length) {
      return { status: "no-retryable-product-entries" as const, quarter: input.quarter.id };
    }
    const entry = JSON.parse(input.original.toString("utf8")) as { quoteEvidenceSha256: string };
    const snapshot = JSON.parse(input.readObject(entry.quoteEvidenceSha256).toString("utf8")) as {
      partialResearchQuotes?: { rosterSha256: string; attempts: { sha256: string; observedAt: string }[] };
    };
    const objects = new Map<string, Buffer>();
    if (snapshot.partialResearchQuotes) {
      const digest = researchQuoteRosterDigest(roster);
      assert.equal(snapshot.partialResearchQuotes.rosterSha256, digest, "Original partial quotes belong to another roster.");
      const partials = await (options.partials ?? loadPartialResearchQuotes)(input.quarter.entry, digest, roster, now);
      for (const { schemaVersion, session, rosterSha256, observedAt, evidence, payloadSha256 } of partials) {
        const bytes = Buffer.from(encode({ schemaVersion, session, rosterSha256, observedAt, evidence }));
        assert.equal(sha256(bytes), payloadSha256);
        objects.set(payloadSha256, bytes);
      }
      for (const attempt of snapshot.partialResearchQuotes.attempts) {
        const bytes = objects.get(attempt.sha256);
        assert.ok(bytes, "An original partial quote source is missing.");
        assert.equal((JSON.parse(bytes.toString("utf8")) as { observedAt: string }).observedAt, attempt.observedAt);
      }
    }
    const initial = { ...input, attempts: [], observedBy: now,
      readObject: (digest: string) => objects.get(digest) ?? input.readObject(digest) };
    const saved = await save(initial, null);
    head = await loadRevision(input.quarter.id, saved.sha256, now);
    assert.ok(head, "The original product entry revision is missing after publication.");
  }
  const forecasts = head.input.frozenForecasts.toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  const portfolios = JSON.parse(head.input.frozenPortfolios.toString("utf8"));
  const targetTickers = unresolvedProductEntryTickers(head.receipt, forecasts, portfolios);
  if (!targetTickers.length) return { status: "no-retryable-product-entries" as const, quarter: input.quarter.id };
  const result = await (options.collect ?? collectTargetedResearchQuotes)(calendar, input.quarter.entry, roster, targetTickers);
  if (result.status !== "targeted-entry-quotes") {
    return { status: "waiting-for-product-entry-quotes" as const, quarter: input.quarter.id,
      targets: targetTickers.length, conflicts: result.conflicts.length };
  }
  const attempt = createTargetedProductEntryAttempt({ quarter: input.quarter, decisionManifestSha256: input.decisionManifestSha256,
    forecasts, portfolios, snapshot: result.snapshot, targetTickers, recordedAt: Date.now() });
  const objects = new Map(result.objects);
  objects.set(attempt.quoteSha256, attempt.quoteBytes);
  const parent = head;
  const next: ReconcileInput = { ...parent.input, observedBy: Date.now(), attempts: [...parent.input.attempts, attempt.bytes],
    readObject: (digest) => objects.get(digest) ?? parent.input.readObject(digest) };
  const saved = await save(next, parent.sha256);
  return { status: "product-entry-revised" as const, quarter: input.quarter.id, revisionSha256: saved.sha256,
    targeted: targetTickers.length, verified: result.snapshot.quotes.length, coverage: saved.receipt.coverage };
}
