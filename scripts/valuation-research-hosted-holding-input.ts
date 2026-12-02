import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { installPublicCaptureBundle, type PublicCaptureTrust } from "./valuation-research-public-capture-bundle.ts";
import { loadPublicCaptureRecord, publicCaptureHead, type PublicCaptureHead, type PublicCaptureRecord } from "./valuation-research-public-capture-store.ts";
import { installHostedPublicPreparation } from "./valuation-research-public-hosted-bundle.ts";
import { loadSelectedHostedPublicPreparation } from "./valuation-research-public-preparation-store.ts";
import { publicHoldingCohortPath } from "./valuation-research-holding-collection.ts";
import { publicShadowQuarterRegistrationFile } from "./valuation-research-public-shadow-registration.ts";

type Dependencies = {
  head: (quarter: string) => Promise<PublicCaptureHead | null>;
  record: (quarter: string, digest: string) => Promise<PublicCaptureRecord | null>;
  preparation: typeof loadSelectedHostedPublicPreparation;
};
const hosted: Dependencies = { head: publicCaptureHead, record: loadPublicCaptureRecord, preparation: loadSelectedHostedPublicPreparation };

async function restoreHostedPublicCohort(root: string, quarter: string, requireEntry: boolean, dependencies: Dependencies) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.ok(quarter >= "2026q4");
  const destination = publicHoldingCohortPath(root, quarter);
  assert.ok(!existsSync(destination), "Use a fresh hosted holding input directory.");
  const head = await dependencies.head(quarter);
  if (!head || head.kind === "decision-attempt" || requireEntry && head.kind !== "entry") return null;
  assert.ok(Number.isSafeInteger(head.sequence) && head.sequence >= 0);
  const chain: PublicCaptureRecord[] = [];
  for (let digest: string | null = head.sha256, sequence = head.sequence; digest !== null; sequence--) {
    assert.ok(sequence >= 0, "Invalid hosted capture chain length.");
    const record = await dependencies.record(quarter, digest);
    assert.ok(record && record.sha256 === digest && record.sequence === sequence, "Hosted capture chain is incomplete.");
    chain.unshift(record);
    digest = record.parentSha256;
  }
  assert.equal(chain.length, head.sequence + 1, "Hosted capture chain is incomplete.");
  assert.equal(chain.at(-1)?.kind, head.kind);
  for (const [index, record] of chain.entries()) {
    const prior = chain[index - 1];
    assert.ok(!prior ? record.kind !== "entry" : prior.kind === "decision-attempt"
      ? record.kind === "decision-attempt" || record.kind === "decision"
      : record.kind === "entry", "Invalid hosted capture stage sequence.");
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(root, ".hosted-holding-input-"));
  try {
    let trust: PublicCaptureTrust | undefined;
    if (quarter !== "2026q4") {
      const preparation = await dependencies.preparation(quarter);
      assert.ok(preparation, "The registered hosted preparation is missing.");
      const prepared = join(staging, "preparation");
      installHostedPublicPreparation(quarter, prepared, preparation);
      trust = { calendarBytes: readFileSync("research/valuation/prospective-calendar.json"),
        quarterRegistrationBytes: readFileSync(join(prepared, publicShadowQuarterRegistrationFile)) };
    }
    const archive = join(staging, "cohort");
    for (const record of chain) installPublicCaptureBundle(quarter, archive, record, record.kind, trust);
    if (requireEntry) {
      const attempts = join(archive, "entry", "price-attempts");
      const available = existsSync(attempts) && readdirSync(attempts).some((name) =>
        existsSync(join(attempts, name, "steps", "entries", "entry-intake.json")));
      if (!available) return null;
    }
    assert.ok(!existsSync(destination), "Hosted holding input destination already exists.");
    renameSync(archive, destination);
    return { status: "restored" as const, quarter, path: destination, sha256: head.sha256 };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function restoreHostedPublicHoldingInput(root: string, quarter: string, dependencies: Dependencies = hosted) {
  return await restoreHostedPublicCohort(root, quarter, true, dependencies) ?? { status: "awaiting-entry-evidence" as const, quarter };
}

export async function restoreHostedPublicDecisionInput(root: string, quarter: string, dependencies: Dependencies = hosted) {
  return await restoreHostedPublicCohort(root, quarter, false, dependencies) ?? { status: "awaiting-decision-evidence" as const, quarter };
}
