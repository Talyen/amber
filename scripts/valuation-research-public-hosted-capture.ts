import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { publicHostedCapturePhase } from "./valuation-research-hosted-public-clock.ts";
import { exchangeDate } from "../src/lib/market-price.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import type { PublicCaptureTrust } from "./valuation-research-public-capture-bundle.ts";
import { installHostedPublicPreparation } from "./valuation-research-public-hosted-bundle.ts";
import { loadHostedPublicPreparation, loadSelectedHostedPublicPreparation, selectHostedPublicPreparation, verifyHostedPublicPreparationAccess } from "./valuation-research-public-preparation-store.ts";
import { verifiedPreparationMembers } from "./valuation-research-public-preparation-backup.ts";
import { publicPreparationAvailable, publicPreparationDirectory } from "./valuation-research-public-shadow-preparation.ts";
import { loadPublicShadowRegistration, publicShadowQuarterRegistrationFile } from "./valuation-research-public-shadow-registration.ts";

const manifestPath = "decision/steps/forecast/decision-forecast-intake.json";
const mirrorReceipt = ".shared-public-capture.json";
const shadowScript = "scripts/valuation-research-public-shadow.ts";
const captureBudget = 40 * 60 * 1000;

export { publicHostedCapturePhase };

function configuration(requestedQuarter?: string) {
  const calendarBytes = readFileSync("research/valuation/prospective-calendar.json");
  const calendar = readProspectiveCalendar(JSON.parse(calendarBytes.toString("utf8")));
  const firstScope = loadPublicShadowRegistration(calendar);
  const quarter = requestedQuarter ?? firstScope.quarter;
  const recurring = quarter !== firstScope.quarter;
  assert.ok(quarter >= firstScope.quarter, "The public capture schedule starts with the December 2026 cohort.");
  const { decision, entry } = recurring ? prospectiveQuarter(calendar, quarter) : firstScope;
  const base = JSON.parse(readFileSync("research/valuation/prospective-registration.json", "utf8")) as {
    baselineReview: { reviewWithinDays: number };
  };
  const reviewWithinDays = base.baselineReview.reviewWithinDays;
  assert.ok(Number.isSafeInteger(reviewWithinDays) && reviewWithinDays > 0);
  return { scope: { quarter, decision, entry }, firstScope, recurring, reviewWithinDays, calendarBytes };
}

function notices(value: unknown) {
  console.log(JSON.stringify(value));
}

export function captureClosureIssue(phase: string, now: number, entry: { date: string; closeAt: string },
  head: "decision-attempt" | "decision" | "entry" | null, statuses: readonly string[] = []) {
  const hasDecision = head === "decision" || head === "entry";
  if (!hasDecision && phase === "decision" && now >= Date.parse(entry.closeAt) - 2 * 60 * 60_000) {
    return "decision-freeze-at-risk";
  }
  if (!hasDecision && (phase === "closure" || phase === "entry" && exchangeDate(now) === entry.date)) {
    return "missed-decision-freeze-window";
  }
  if (phase === "closure" && head !== "entry") return "missing-entry-evidence";
  if (phase === "closure" && !statuses.some(status => status === "entry-complete" || status === "entry-retained")) {
    return "missing-entry-attempt";
  }
  return null;
}

function requireCaptureClosure(phase: string, entry: { date: string; closeAt: string },
  head: "decision-attempt" | "decision" | "entry" | null, statuses: readonly string[] = []) {
  const issue = captureClosureIssue(phase, Date.now(), entry, head, statuses);
  if (issue) throw new Error(issue);
}

type ChildReceipt = { status?: string; best?: { entryStates: Record<string, number>; inconsistentEntryMarks: number } | null };

export async function runPublicCaptureProcess(executable: string, args: readonly string[],
  env: NodeJS.ProcessEnv, budget: number) {
  const child = spawn(executable, args, { env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const receipts: ChildReceipt[] = [];
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    try {
      const receipt = JSON.parse(line) as ChildReceipt | null;
      if (typeof receipt?.status === "string") receipts.push({ status: receipt.status,
        ...(Object.hasOwn(receipt, "best") ? { best: receipt.best } : {}) });
    } catch { /* The child also writes non-JSON progress. */ }
  });
  let timedOut = false;
  let signalFailure: unknown;
  const timer = setTimeout(() => {
    if (child.pid === undefined) return;
    timedOut = true;
    // The capture starts more Node and Python processes that must stop before archiving.
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") signalFailure = error; }
  }, budget);
  try {
    const [status] = await once(child, "close");
    if (signalFailure) throw signalFailure;
    return { receipts, succeeded: status === 0 && !timedOut, timedOut };
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

async function runShadow(archive: string, sources: string, command = "capture") {
  const publicEnvironment = { ...process.env };
  delete publicEnvironment.DATABASE_URL;
  const result = await runPublicCaptureProcess(process.execPath, [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", shadowScript, command, archive, sources,
  ], publicEnvironment, command === "status" ? 30_000 : captureBudget);
  for (const receipt of result.receipts) notices(receipt);
  if (result.timedOut) notices({ status: "capture-process-timed-out" });
  return result;
}

function copyLocalPreparation(local: string, archive: string, scope: ReturnType<typeof loadPublicShadowRegistration>) {
  const basis = publicPreparationAvailable(local, "regular") ? "regular" : "early-backup";
  if (!publicPreparationAvailable(local, basis)) return false;
  const { members } = verifiedPreparationMembers(local, basis, scope, "preparation", Date.now());
  for (const [name, bytes] of members) {
    const path = join(archive, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
  }
  return true;
}

function recurringPreparationDirectory(archive: string) {
  return publicPreparationDirectory(archive, publicPreparationAvailable(archive, "regular") ? "regular" : "early-backup");
}

function mirrorReceiptFor(archive: string) {
  const path = join(archive, mirrorReceipt);
  if (!existsSync(path)) return null;
  const receipt = JSON.parse(readFileSync(path, "utf8")) as { sha256: string };
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/);
  return receipt.sha256;
}

function publishMirrorReceipt(archive: string, sha256: string) {
  const scratch = mkdtempSync(join(archive, ".shared-capture-receipt-"));
  try {
    const staged = join(scratch, "receipt.json");
    writeFileSync(staged, JSON.stringify({ sha256 }) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(staged, join(archive, mirrorReceipt));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function runPublicHostedCapture(local?: string, fundSources?: string, requestedQuarter?: string) {
  const { scope, firstScope, recurring, reviewWithinDays, calendarBytes } = configuration(requestedQuarter);
  const { quarter } = scope;
  const phase = publicHostedCapturePhase(scope, reviewWithinDays, Date.now(), Boolean(local && fundSources));
  if (phase === "prepare" && local && fundSources) {
    const capture = await runShadow(local, fundSources, "prepare-registered");
    if (!capture.succeeded) throw new Error("Local public preparation could not finish.");
    return;
  }
  if (phase !== "decision" && phase !== "entry" && phase !== "closure" && phase !== "restore") {
    notices({ status: "waiting-for-capture-window", quarter });
    return;
  }
  const store = await import("./valuation-research-public-capture-store.ts");
  const bundles = await import("./valuation-research-public-capture-bundle.ts");
  const locked = await store.withPublicCaptureLock(quarter, async () => {
    const head = await store.publicCaptureHead(quarter);
    const mirrored = local ? mirrorReceiptFor(local) : null;
    const hasDecision = head?.kind === "decision" || head?.kind === "entry";
    if (phase === "closure" && head?.kind !== "entry") requireCaptureClosure(phase, scope.entry, head?.kind ?? null);
    if (phase === "decision" && hasDecision && (!local || mirrored === head?.sha256)) {
      notices({ status: "decision-already-frozen", quarter });
      return;
    }
    if (phase === "entry" && local && fundSources && mirrored && mirrored === head?.sha256 &&
        (await runShadow(local, recurring ? join(recurringPreparationDirectory(local), "fund-sources") : fundSources, "status"))
          .receipts.some(({ status }) => status === "entry-complete")) {
      return;
    }
    if ((phase === "entry" || phase === "restore") && !hasDecision) {
      requireCaptureClosure(phase, scope.entry, head?.kind ?? null);
      notices({ status: "missed-decision-freeze-window", quarter });
      return;
    }
    if (phase === "restore" && mirrored === head?.sha256) {
      notices({ status: "local-capture-mirror-current", quarter });
      return;
    }
    const scratch = mkdtempSync(join(tmpdir(), "amber-public-capture-"));
    const archive = join(scratch, "cohort");
    mkdirSync(archive, { mode: 0o700 });
    try {
      const preparedDirectory = join(scratch, "trusted-preparation");
      let trust: PublicCaptureTrust | undefined;
      if (recurring) {
        const preparation = head ? await loadSelectedHostedPublicPreparation(quarter) : await selectHostedPublicPreparation(quarter);
        if (!preparation) {
          requireCaptureClosure(phase, scope.entry, head?.kind ?? null);
          notices({ status: "waiting-for-hosted-preparation", quarter });
          return;
        }
        installHostedPublicPreparation(quarter, preparedDirectory, preparation);
        trust = { calendarBytes, quarterRegistrationBytes: readFileSync(join(preparedDirectory, publicShadowQuarterRegistrationFile)) };
      }
      const chain: NonNullable<Awaited<ReturnType<typeof store.loadPublicCaptureRecord>>>[] = [];
      for (let digest = head?.sha256 ?? null, expected = head?.sequence ?? -1; digest !== null; expected--) {
        const record = await store.loadPublicCaptureRecord(quarter, digest);
        assert.ok(record && record.sha256 === digest && record.sequence === expected);
        chain.unshift(record);
        digest = record.parentSha256;
      }
      assert.equal(chain.length, (head?.sequence ?? -1) + 1, "Incomplete hosted capture history.");
      for (const record of chain) bundles.installPublicCaptureBundle(quarter, archive, record, record.kind, trust);
      const baseline = bundles.capturePublicSnapshotManifest(archive);

      function mirror() {
        const latest = chain.at(-1);
        if (!local || !latest || latest.sha256 === mirrored ||
            latest.kind === "decision-attempt") return;
        if (mirrored) {
          const index = chain.findIndex((record) => record.sha256 === mirrored);
          assert.ok(index >= 0, "The local mirror does not belong to the hosted capture chain.");
          for (const record of chain.slice(index + 1)) {
            bundles.installPublicCaptureBundle(quarter, local, record, record.kind, trust);
            publishMirrorReceipt(local, record.sha256);
          }
        } else {
          // Install a complete verified tree before allowing local checkpoint readers to see it.
          mkdirSync(local, { recursive: true, mode: 0o700 });
          const temp = mkdtempSync(join(local, ".shared-public-capture-"));
          try {
            for (const record of chain) bundles.installPublicCaptureBundle(quarter, temp, record, record.kind, trust);
            const members = [publicShadowQuarterRegistrationFile, "decision-backup", "decision", "entry"]
              .filter((name) => existsSync(join(temp, name)));
            const preserve = members.some((name) => existsSync(join(local, name)))
              ? mkdtempSync(join(local, ".retained-local-capture-")) : null;
            for (const name of members) {
              const target = join(local, name);
              if (preserve && existsSync(target)) renameSync(target, join(preserve, name));
              renameSync(join(temp, name), target);
            }
            publishMirrorReceipt(local, latest.sha256);
          } finally {
            rmSync(temp, { recursive: true, force: true });
          }
        }
        notices({ status: "local-capture-mirror-synchronized", quarter, sha256: latest.sha256 });
      }

      if (phase === "decision" && !head) {
        if (recurring) {
          const basis = publicPreparationAvailable(preparedDirectory, "regular") ? "regular" : "early-backup";
          renameSync(join(preparedDirectory, publicShadowQuarterRegistrationFile), join(archive, publicShadowQuarterRegistrationFile));
          renameSync(recurringPreparationDirectory(preparedDirectory), publicPreparationDirectory(archive, basis));
        } else if (!(local && copyLocalPreparation(local, archive, firstScope))) {
          const preparation = await selectHostedPublicPreparation(quarter);
          if (!preparation) {
            requireCaptureClosure(phase, scope.entry, null);
            notices({ status: "waiting-for-hosted-preparation", quarter });
            return;
          }
          installHostedPublicPreparation(quarter, archive, preparation);
        }
      }
      if (phase === "closure") {
        const result = await runShadow(archive, recurring ? join(recurringPreparationDirectory(archive), "fund-sources") : archive, "status");
        assert.ok(result.succeeded, "Cannot verify the final entry evidence.");
        const evidence = result.receipts.find(({ status, best }) =>
          (status === "entry" || status === "entry-complete") && best);
        const statuses = result.receipts.map(({ status }) => status ?? "");
        if (evidence?.best) statuses.push("entry-retained");
        requireCaptureClosure(phase, scope.entry, head?.kind ?? null, statuses);
        notices({ status: "capture-closure-complete", quarter, entryStates: evidence?.best?.entryStates,
          inconsistentEntryMarks: evidence?.best?.inconsistentEntryMarks });
      } else if (phase !== "restore" && !(phase === "decision" && hasDecision) &&
          publicHostedCapturePhase(scope, reviewWithinDays, Date.now()) === phase) {
        const shadow = await runShadow(archive, recurring ? join(recurringPreparationDirectory(archive), "fund-sources") : fundSources ?? archive);
        if (phase === "entry" && publicHostedCapturePhase(scope, reviewWithinDays, Date.now()) !== "entry") {
          mirror();
          notices({ status: "entry-review-window-ended", quarter });
          return;
        }
        const frozen = existsSync(join(archive, manifestPath));
        const kind = phase === "entry" ? "entry" : frozen ? "decision" : "decision-attempt";
        if (JSON.stringify(bundles.capturePublicSnapshotManifest(archive)) !== JSON.stringify(baseline)) {
          const bytes = bundles.packPublicCaptureBundle(quarter, archive, kind, baseline, trust);
          const saved = await store.savePublicCaptureRecord(quarter, kind, head?.sha256 ?? null, bytes, trust);
          chain.push({ ...saved, kind, parentSha256: head?.sha256 ?? null, bytes });
          notices({ status: saved.status, quarter, kind, sha256: saved.sha256, bytes: bytes.length });
        }
        mirror();
        if (!shadow.succeeded) throw new Error("Public market capture stopped before producing a complete attempt. A later run can retry.");
        if (phase === "decision" && !frozen) requireCaptureClosure(phase, scope.entry, "decision-attempt");
      } else {
        mirror();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  if (!locked.acquired) notices({ status: "capture-running-elsewhere", quarter });
}

if (import.meta.main) {
  try {
    const { positionals: [command, local, fundSources, ...extra], values } = parseArgs({
      allowPositionals: true, options: { quarter: { type: "string" } },
    });
    assert.ok(!extra.length && ((command === "plan" || command === "verify") && !local ||
      command === "run" && (!!local === !!fundSources)),
      "Use plan, verify, or run [LOCAL_ARCHIVE FUND_SOURCES], optionally with --quarter YYYYqN.");
    if (command === "plan" || command === "verify") {
      const { scope, recurring, reviewWithinDays } = configuration(values.quarter);
      if (command === "verify") {
        const { verifyPublicCaptureAccess, withPublicCaptureLock } = await import("./valuation-research-public-capture-store.ts");
        await Promise.all([verifyPublicCaptureAccess(), verifyHostedPublicPreparationAccess()]);
        const lock = await withPublicCaptureLock(scope.quarter, async () => true);
        notices({ status: lock.acquired ? "capture-lock-verified" : "capture-running-elsewhere", quarter: scope.quarter });
        const python = spawnSync(process.env.AMBER_SHADOW_PYTHON ?? "python3", ["--version"], { encoding: "utf8" });
        assert.equal(python.status, 0, "Python is required for the exchange evidence collectors.");
        const scratch = mkdtempSync(join(tmpdir(), "amber-public-capture-verify-"));
        try {
          const preparation = recurring ? await loadHostedPublicPreparation(scope.quarter) : null;
          if (preparation) installHostedPublicPreparation(scope.quarter, scratch, preparation);
          if (!recurring || preparation) {
            const sources = recurring ? join(recurringPreparationDirectory(scratch), "fund-sources") : scratch;
            assert.ok((await runShadow(scratch, sources, "status")).succeeded, "The public shadow runner could not read its registration.");
          } else {
            notices({ status: "waiting-for-hosted-preparation", quarter: scope.quarter });
          }
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      }
      notices({ status: command === "verify" ? "ready" : "plan", quarter: scope.quarter, decision: scope.decision,
        entry: scope.entry, phase: publicHostedCapturePhase(scope, reviewWithinDays, Date.now()) });
    } else {
      await runPublicHostedCapture(local ? resolve(local) : undefined, fundSources ? resolve(fundSources) : undefined, values.quarter);
    }
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Capture stopped (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted public capture stopped.");
    process.exitCode = 1;
  }
}
