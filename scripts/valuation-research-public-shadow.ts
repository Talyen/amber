import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { verifyPublicCashConversionPin } from "./valuation-research-cash-conversion.ts";
import { verifyPublicProfitabilityPin } from "./valuation-research-public-profitability.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { publicCloseListingFile } from "./valuation-research-live-source.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { replayProspectiveFundSources } from "./valuation-research-prospective-fund-sources.ts";
import { identitySourceDirectory, identitySourceReceipt } from "./valuation-research-prospective-identity-sources.ts";
import { publicActualCoveragePolicy, publicEqualWeightPolicy, publicIncumbentRankingPolicy,
  publicRankWeightPolicy } from "./valuation-research-public-portfolio-controls.ts";
import { publicPreparationAvailable, publicPreparationDirectory, publicPreparationReceipt, publicPreparationWindow,
  retainPublicPreparation, selectPublicPreparation } from "./valuation-research-public-shadow-preparation.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";
import { mergePublicEntryAttempts, readPublicShadowEntryAttempts } from "./valuation-research-public-shadow-entry-merge.ts";
import { loadPublicShadowRegistration, registerPublicShadowQuarter } from "./valuation-research-public-shadow-registration.ts";

type EngineCoverage = { pairedRanking: { eligibleIssuers: number } };
type EngineReport = { roster: EngineCoverage; marketCapGroups: Record<string, EngineCoverage> };

const [mode, archivePath, sourcePath, entryPath] = process.argv.slice(2);
assert.ok(archivePath && sourcePath && (mode === "status" || mode === "capture" || mode === "register" || (mode === "replay" && entryPath) ||
  (mode === "prepare" && (entryPath === undefined || entryPath === "replay"))),
  "Supply status, capture, register, or prepare, a private shadow archive, and the fund source directory. " +
  "Replay accepts a decision and an entry source directory. Prepare accepts an optional replay flag for archived SEC inputs.");
const archive = resolve(archivePath);
const rosterSources = resolve(sourcePath);
const python = process.env.AMBER_SHADOW_PYTHON || "python3";
const calendar = readProspectiveCalendar(json("research/valuation/prospective-calendar.json"));
const scope = mode === "register" ? await registerPublicShadowQuarter(archive, rosterSources, calendar) :
  loadPublicShadowRegistration(calendar, archive);
const { registration, decision, entry } = scope;
const equalWeightRegistrationSha256 = mode === "capture" || mode === "status" || mode === "register"
  ? publicEqualWeightPolicy(decision.closeAt) : undefined;
const incumbentRankingRegistrationSha256 = mode === "capture" || mode === "status" || mode === "register"
  ? publicIncumbentRankingPolicy(decision.closeAt).registrationSha256 : undefined;
const actualCoverageRegistrationSha256 = mode === "capture" || mode === "status" || mode === "register"
  ? publicActualCoveragePolicy(decision.closeAt).registrationSha256 : undefined;
const rankWeightRegistrationSha256 = mode === "capture" || mode === "status" || mode === "register"
  ? publicRankWeightPolicy(decision.closeAt).registrationSha256 : undefined;
if (mode === "capture" || mode === "status") {
  const quarterlyReceipt = join(rosterSources, "receipt.json");
  if (scope.quarterly) {
    assert.equal(digest(quarterlyReceipt), registration.fundRosterReceiptSha256, "The fund source receipt differs from the quarter registration.");
  } else if (existsSync(quarterlyReceipt)) {
    assert.ok(!json<{ quarter?: string }>(quarterlyReceipt).quarter, "Register the quarterly fund archive before capture.");
  }
}
const decisionRoot = join(archive, "decision");
const entryRoot = join(archive, "entry");

function json<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function digest(path: string) {
  return sha256(readFileSync(path));
}

function dispatch(script: string, args: string[], receipt?: string) {
  const isPython = script.endsWith(".py");
  const command = isPython ? python : process.execPath;
  const invocation = isPython ? [script, ...args] :
    ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", script, ...args];
  const fd = receipt ? openSync(receipt, "wx") : null;
  try {
    const outcome = spawnSync(command, invocation, {
      stdio: ["ignore", fd ?? "inherit", "inherit"], env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    if (outcome.error) throw outcome.error;
    assert.equal(outcome.status, 0, `${script} stopped before publishing its research receipt.`);
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function place(source: string, destination: string) {
  const existing = existsSync(destination);
  if (existing) {
    const identicalPath = realpathSync(destination) === realpathSync(source);
    const identicalFile = !identicalPath && statSync(source).isFile() && statSync(destination).isFile() &&
      digest(source) === digest(destination);
    assert.ok(identicalPath || identicalFile, `Unexpected source at ${destination}.`);
  } else {
    assert.ok(existsSync(source), `Missing source ${source}.`);
    symlinkSync(relative(realpathSync(dirname(destination)), realpathSync(source)), destination);
  }
}

function copyLinks(from: string, to: string, names: readonly string[]) {
  for (const name of names) place(join(from, name), join(to, name));
}

function runStep(work: string, key: string, ledger: string, report: string, script: string, command: (output: string) => string[]) {
  const steps = join(work, "steps");
  mkdirSync(steps, { recursive: true });
  const published = join(steps, key);
  if (!existsSync(published)) {
    const temporary = mkdtempSync(join(steps, `.${key}-`));
    try {
      const retainedLedger = join(work, ledger);
      const retainedReport = join(work, report);
      const restored = existsSync(retainedLedger) || existsSync(retainedReport);
      if (restored) {
        assert.ok(existsSync(retainedLedger) && existsSync(retainedReport), `The restored ${key} step is incomplete.`);
        const fields: Record<string, string> = {
          identity: "ledgerSha256", catalogs: "outputLedgerSha256", financials: "outputLedgerSha256",
          shares: "outputLedgerSha256", cta: "quoteLedgerSha256", "nasdaq-volume": "quoteLedgerSha256",
          official: "quoteLedgerSha256", checked: "ledgerSha256", preview: "forecastLedgerSha256",
          forecast: "forecastLedgerSha256", entries: "entryLedgerSha256",
        };
        const field = fields[key];
        assert.ok(field, `Unexpected restored research step: ${key}.`);
        assert.equal(json<Record<string, string>>(retainedReport)[field], digest(retainedLedger),
          `The restored ${key} ledger differs from its receipt.`);
        linkSync(retainedLedger, join(temporary, ledger));
        linkSync(retainedReport, join(temporary, report));
      } else {
        dispatch(script, command(join(temporary, ledger)), join(temporary, report));
      }
      assert.ok(existsSync(join(temporary, ledger)));
      json(join(temporary, report));
      renameSync(temporary, published);
    } finally {
      rmSync(temporary, { force: true, recursive: true });
    }
  }
  copyLinks(published, work, [ledger, report]);
  return join(published, report);
}

const reports = {
  forecast: "decision-forecast-intake.json", decision: "decision-forecast-ledger.json",
  entry: "entry-intake.json", entries: "entry-ledger.json",
};
const scripts = {
  identity: "scripts/valuation-research-prospective-equity-intake.ts",
  catalogs: "scripts/valuation-research-prospective-issuer-catalogs.ts",
  financials: "scripts/valuation-research-prospective-financial-rehearsal.ts",
  shares: "scripts/valuation-research-prospective-issued-shares.py",
  cta: "scripts/valuation-research-prospective-cta-intake.py",
  download: "scripts/valuation-research-cta-download.py",
  nasdaq: "scripts/valuation-research-prospective-nasdaq-intake.py",
  check: "scripts/valuation-research-prospective-quote-crosscheck.ts",
  model: "scripts/valuation-research-prospective-engine-rehearsal.ts",
  entry: "scripts/valuation-research-prospective-public-entry.ts",
};
const ctaPins = ["share-ledger.json", "share-intake.json", "cta-ledger.json", "cta-intake.json"];
const displayPins = ["nasdaq-ledger.json", "nasdaq-intake.json"];
const closePins = ["nasdaq-official-ledger.json", "nasdaq-official-intake.json",
  "quote-crosscheck-official-ledger.json", "quote-crosscheck-official-intake.json"];

async function prepareDecision(root: string, quarterly: boolean, preparation: "collect" | "replay" = "collect") {
  mkdirSync(root, { recursive: true });
  const fundArchive = join(root, "fund-sources");
  if (quarterly) {
    const prepared = existsSync(join(root, "steps", "identity"));
    assert.ok(preparation === "collect" || !prepared, "Replay uses a fresh preparation archive with the recorded SEC sources.");
    if (prepared) await replayProspectiveFundSources(rosterSources);
    place(rosterSources, fundArchive);
  } else {
    assert.ok(!existsSync(fundArchive), "Use the first formation's original preparation archive for the registered December capture.");
    const fundFiles = ["ijr", "spsm", "ijh", "mdy"].flatMap((fund) => [`${fund}-index.html`, `${fund}-september.xml`]);
    copyLinks(rosterSources, root, fundFiles);
  }
  const identityReceipt = runStep(root, "identity", "equity-ledger.json", "identity-intake.json", scripts.identity,
    (output) => [root, output, preparation, ...(quarterly ? [fundArchive] : [])]);
  const identity = json<{ quarter?: string; ledgerSha256: string; fundSourceReceiptSha256?: string }>(identityReceipt);
  if (quarterly) {
    assert.ok(identity.quarter, "The equity ledger must be prepared from the quarterly archive.");
    assert.equal(identity.fundSourceReceiptSha256, digest(join(fundArchive, "receipt.json")));
    assert.equal(identity.ledgerSha256, digest(join(root, "equity-ledger.json")));
  }
  const catalogReceipt = runStep(root, "catalogs", "cat-ledger.json", "catalog-intake.json", scripts.catalogs,
    (output) => [root, preparation, output]);
  if (quarterly) {
    const catalog = json<{ intakeSha256: string; outputLedgerSha256: string }>(catalogReceipt);
    assert.equal(catalog.intakeSha256, digest(identityReceipt));
    assert.equal(catalog.outputLedgerSha256, digest(join(root, "cat-ledger.json")));
    console.log(JSON.stringify({ status: "prepared", quarter: identity.quarter, identityReceipt, catalogReceipt }));
  }
}

function basicPrices(work: string, day: string) {
  dispatch(scripts.download, [work, day]);
  runStep(work, "cta", "cta-ledger.json", "cta-intake.json", scripts.cta, (output) => [work, output]);
}

function checkedPrices(work: string) {
  const windows = join(work, "price-attempts");
  mkdirSync(windows, { recursive: true });
  const partial = readdirSync(windows, { withFileTypes: true }).filter(child => child.isDirectory() &&
    /^attempt-[A-Za-z0-9]+$/.test(child.name) && !existsSync(join(windows, child.name, closePins[3])))
    .map(child => child.name).sort().at(-1);
  const attempt = partial ? join(windows, partial) : mkdtempSync(join(windows, "attempt-"));
  copyLinks(work, attempt, ctaPins);
  runStep(attempt, "nasdaq-volume", displayPins[0], displayPins[1], scripts.nasdaq, (output) =>
    [attempt, "collect", output, "--previous-attempts", windows]);
  runStep(attempt, "official", closePins[0], closePins[1], scripts.nasdaq, (output) =>
    [attempt, "collect", output, "--basis", "official", "--previous-attempts", windows]);
  // Each attempt retains its own charts. Only an accepted chart for the same price and window can be reused.
  runStep(attempt, "checked", closePins[2], closePins[3], scripts.check, (output) =>
    [attempt, "collect", output, "official", windows, "--verify-listings"]);
  return attempt;
}

function decisionForecast(attempt: string, inputs: string) {
  const pinnedFinancials = ["identity-intake.json", "catalog-intake.json", "financial-ledger.json", "financial-report.json"];
  copyLinks(inputs, attempt, pinnedFinancials);
  copyLinks(identitySourceDirectory(inputs), attempt, [identitySourceReceipt]);
  copyLinks(decisionRoot, attempt, [publicPreparationReceipt]);
  const preview = runStep(attempt, "preview", "preview-ledger.json", "preview-intake.json", scripts.model, (output) =>
    [attempt, "official-crosschecked", output]);
  const report = json<EngineReport>(preview);
  const insufficient = registration.comparison.minimumDistinctPairedIssuers;
  const belowFloor = ["large", "mid", "small"].filter((size) => (report.marketCapGroups[size]?.pairedRanking.eligibleIssuers ?? 0) < insufficient);
  if (belowFloor.length && Date.now() < Date.parse(entry.closeAt) - 2 * 60 * 60_000) {
    console.log(JSON.stringify({ status: "waiting-for-full-size-coverage", belowFloor, attempt }));
    return;
  }
  const frozen = runStep(decisionRoot, "forecast", reports.decision, reports.forecast, scripts.model, (output) =>
    [attempt, "official-crosschecked", output, "freeze", ...(scope.quarterly ? [archive] : [])]);
  console.log(JSON.stringify({ status: "frozen", receipt: frozen, attempt }));
}

function entryResults(formation: string, formationReport: string, quotes: string, target: string) {
  return runStep(target, "entries", reports.entries, reports.entry, scripts.entry, (output) =>
    [formation, formationReport, quotes, output]);
}

function reconcileEntry(work: string, save = false) {
  const formationHash = digest(join(decisionRoot, reports.decision));
  const candidates = readPublicShadowEntryAttempts(work, formationHash);
  if (!candidates.length) return null;
  const merged = mergePublicEntryAttempts(candidates);
  const bytes = encode(merged);
  const mergedDirectory = join(work, "reconciled");
  const hash = sha256(bytes);
  const path = join(mergedDirectory, hash + ".json");
  if (save) {
    mkdirSync(mergedDirectory, { recursive: true });
    if (existsSync(path)) {
      assert.equal(digest(path), hash);
    } else {
      const temporary = mkdtempSync(join(mergedDirectory, ".merge-"));
      try {
        const staged = join(temporary, "ledger.json");
        writeFileSync(staged, bytes, { flag: "wx" });
        renameSync(staged, path);
      } finally {
        rmSync(temporary, { force: true, recursive: true });
      }
    }
  }
  return { path: existsSync(path) ? path : null, entryStates: merged.entryStates, inconsistentEntryMarks: merged.conflicts.length };
}

function gate(now: number, frozen: boolean, best: ReturnType<typeof reconcileEntry>) {
  if (exchangeDate(now) < decision.date) return "waiting-for-decision-day";
  if (now < Date.parse(decision.closeAt)) return "prepare";
  if (now < Date.parse(entry.closeAt)) return frozen ? "waiting-for-entry-close" : "decision";
  if (!frozen) return "missed-decision-freeze-window";
  if (best && !best.entryStates.unresolved && !best.inconsistentEntryMarks) return "entry-complete";
  return "entry";
}

function readFrozen() {
  const step = join(decisionRoot, "steps", "forecast");
  const files = [reports.decision, reports.forecast];
  if (existsSync(step)) {
    copyLinks(step, decisionRoot, files);
  } else {
    const retained = files.filter((name) => existsSync(join(decisionRoot, name)));
    if (!retained.length) return false;
    assert.equal(retained.length, files.length, "The restored forecast is incomplete.");
    runStep(decisionRoot, "forecast", reports.decision, reports.forecast, scripts.model, () => []);
  }
  const receipt = json<{ forecastLedgerSha256: string; frozenAt: string; shadowRegistrationSha256: string;
    equalWeightRegistrationSha256: string; incumbentRankingRegistrationSha256: string;
    actualCoverageRegistrationSha256: string; rankWeightRegistrationSha256: string;
    receiptSha256: Record<string, string>; largeCap?: typeof scope.roster.largeCap }>(join(decisionRoot, reports.forecast));
  const bytes = readFileSync(join(decisionRoot, reports.decision));
  assert.equal(sha256(bytes), receipt.forecastLedgerSha256);
  const ledger = JSON.parse(bytes.toString("utf8")) as { freeze: { receiptSha256?: Record<string, string>; largeCap?: typeof scope.roster.largeCap } };
  assert.deepEqual(receipt.largeCap, scope.roster.largeCap);
  assert.deepEqual(ledger.freeze.largeCap, scope.roster.largeCap);
  verifyPublicCashConversionPin(decision, ledger.freeze.receiptSha256, receipt.receiptSha256);
  verifyPublicProfitabilityPin(decision, ledger.freeze.receiptSha256, receipt.receiptSha256);
  assert.equal(receipt.shadowRegistrationSha256, sha256(scope.primaryBytes));
  assert.equal(receipt.equalWeightRegistrationSha256, equalWeightRegistrationSha256);
  assert.equal(receipt.incumbentRankingRegistrationSha256, incumbentRankingRegistrationSha256);
  assert.equal(receipt.actualCoverageRegistrationSha256, actualCoverageRegistrationSha256);
  assert.equal(receipt.rankWeightRegistrationSha256, rankWeightRegistrationSha256);
  assert.ok(Date.parse(receipt.frozenAt) > Date.parse(decision.closeAt) && Date.parse(receipt.frozenAt) < Date.parse(entry.closeAt));
  return true;
}

function rehearsal(from: string, next: string) {
  assert.ok(from !== archive && next !== archive && from !== next);
  mkdirSync(archive, { recursive: true });
  const decisionSession = json<{ decision: ExchangeSession }>(join(from, "financial-report.json")).decision;
  assert.ok(decisionSession.date < decision.date, "Scheduled formation evidence cannot be written by retrospective replay.");
  const foundation = ["financial-ledger.json", "financial-report.json", ...ctaPins, ...displayPins, ...closePins];
  copyLinks(from, archive, foundation);
  if (existsSync(join(from, publicCloseListingFile))) copyLinks(from, archive, [publicCloseListingFile]);
  const preview = runStep(archive, "preview", "preview-ledger.json", "preview-intake.json", scripts.model, (output) =>
    [archive, "official-crosschecked", output]);
  const result = entryResults(join(archive, "preview-ledger.json"), preview, next, archive);
  console.log(JSON.stringify({ status: "rehearsed", decision: preview, entry: result }));
}

if (mode === "register") {
  console.log(JSON.stringify({ status: "registered", quarter: scope.quarter, decision, entry,
    registrationSha256: sha256(scope.primaryBytes), fundRosterReceiptSha256: registration.fundRosterReceiptSha256,
    incumbentRankingRegistrationSha256, actualCoverageRegistrationSha256, rankWeightRegistrationSha256 }));
} else if (mode === "replay") {
  assert.ok(!scope.quarterly, "Use a separate archive for retrospective forecast and entry rehearsal.");
  rehearsal(rosterSources, resolve(entryPath!));
} else if (mode === "prepare") {
  assert.ok(!scope.quarterly, "Registered preparation uses capture on the decision day.");
  await prepareDecision(decisionRoot, true, entryPath === "replay" ? "replay" : "collect");
} else {
  const frozen = readFrozen();
  const best = frozen ? reconcileEntry(entryRoot, mode === "capture") : null;
  const now = Date.now();
  const phase = gate(now, frozen, best);
  console.log(JSON.stringify({ status: phase, ...(scope.quarterly ? { quarter: scope.quarter } : {}), decision, entry, frozen, best,
    equalWeightRegistrationSha256, incumbentRankingRegistrationSha256, actualCoverageRegistrationSha256, rankWeightRegistrationSha256,
    ...(scope.roster.largeCap ? { largeCap: scope.roster.largeCap } : {}),
    preparationAvailable: { regular: publicPreparationAvailable(archive, "regular"), earlyBackup: publicPreparationAvailable(archive, "early-backup") } }));
  if (mode === "capture" && phase === "prepare") {
    const basis = now < Date.parse(decision.closeAt) - publicPreparationWindow ? "early-backup" : "regular";
    await prepareDecision(publicPreparationDirectory(archive, basis), scope.quarterly);
    console.log(JSON.stringify({ status: "preparation-retained", basis }));
  } else if (mode === "capture" && phase === "decision") {
    let pinned = selectPublicPreparation(archive, decision, now);
    if (!pinned && !scope.quarterly && process.env.DATABASE_URL) {
      const { loadHostedPublicPreparation } = await import("./valuation-research-public-preparation-store.ts");
      const stored = await loadHostedPublicPreparation(scope.quarter);
      if (stored) {
        const { installHostedPublicPreparation } = await import("./valuation-research-public-hosted-bundle.ts");
        if (installHostedPublicPreparation(scope.quarter, archive, stored)) {
          console.log(JSON.stringify({ status: "hosted-preparation-restored", quarter: scope.quarter, sha256: stored.sha256 }));
        }
        pinned = selectPublicPreparation(archive, decision, Date.now());
      }
    }
    if (!pinned) {
      console.log(JSON.stringify({ status: "missed-pre-close-preparation", decision }));
      process.exit(0);
    }
    mkdirSync(decisionRoot, { recursive: true });
    retainPublicPreparation(pinned);
    const inputs = pinned.root;
    runStep(inputs, "financials", "financial-ledger.json", "financial-report.json", scripts.financials, (output) =>
      [inputs, "collect", output, decision.date]);
    runStep(inputs, "shares", "share-ledger.json", "share-intake.json", scripts.shares, (output) => [inputs, "collect", output]);
    basicPrices(inputs, decision.date);
    decisionForecast(checkedPrices(inputs), inputs);
  } else if (mode === "capture" && phase === "entry") {
    const formation = join(decisionRoot, reports.decision);
    const formationReport = join(decisionRoot, reports.forecast);
    const shareFiles = ["share-ledger.json", "share-intake.json"];
    if (shareFiles.some((name) => !existsSync(join(entryRoot, name)))) {
      const temp = mkdtempSync(join(archive, ".entry-"));
      try {
        const prepared = join(temp, "prepared");
        const { receiptSha256 } = json<{ receiptSha256: Record<string, string> }>(formationReport);
        const expectedPreparation = receiptSha256[publicPreparationReceipt];
        const pinned = expectedPreparation ? selectPublicPreparation(archive, decision, now) : null;
        if (expectedPreparation) {
          assert.ok(pinned);
          assert.equal(digest(pinned.path), expectedPreparation);
        }
        dispatch(scripts.entry, ["prepare", formation, formationReport, pinned?.root ?? decisionRoot, prepared]);
        if (!existsSync(entryRoot)) {
          renameSync(prepared, entryRoot);
        } else {
          for (const name of shareFiles) {
            const source = join(prepared, name);
            const destination = join(entryRoot, name);
            if (existsSync(destination)) {
              assert.equal(digest(destination), digest(source), `The restored entry source differs: ${name}.`);
            }
          }
          for (const name of shareFiles) {
            const destination = join(entryRoot, name);
            if (!existsSync(destination)) linkSync(join(prepared, name), destination);
          }
        }
      } finally {
        rmSync(temp, { force: true, recursive: true });
      }
    }
    basicPrices(entryRoot, entry.date);
    const attempt = checkedPrices(entryRoot);
    const next = entryResults(formation, formationReport, attempt, attempt);
    console.log(JSON.stringify({ status: "entry-attempt-retained", latest: next, best: reconcileEntry(entryRoot, true) }));
  }
}
