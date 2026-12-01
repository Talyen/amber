import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { collectProspectiveFundSources, replayProspectiveFundSources } from "./valuation-research-prospective-fund-sources.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { verifiedPreparationMembers } from "./valuation-research-public-preparation-backup.ts";
import { publicPreparationAvailable, publicPreparationDirectory } from "./valuation-research-public-shadow-preparation.ts";
import { loadPublicShadowRegistration, publicShadowQuarterRegistrationFile,
  registerPublicShadowQuarter } from "./valuation-research-public-shadow-registration.ts";

const firstQuarter = "2027q1";
const workDirectory = "fund-source-work";

function calendar() {
  return readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
}

function quarterSchedule(quarter: string) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.ok(quarter >= firstQuarter, "Hosted quarterly preparation begins with the March 2027 cohort.");
  const schedule = calendar();
  return { calendar: schedule, quarter: prospectiveQuarter(schedule, quarter) };
}

function beforeDecision(now: number, decision: { closeAt: string }) {
  assert.ok(Number.isFinite(now) && now < Date.parse(decision.closeAt), "The quarterly registration must precede the decision close.");
}

function onDecisionDate(now: number, decision: { date: string; closeAt: string }) {
  beforeDecision(now, decision);
  assert.equal(exchangeDate(now), decision.date, "The public preparation must use the registered decision session.");
}

function rosterPath(archive: string) {
  const work = join(archive, workDirectory);
  return existsSync(work) ? work : join(publicPreparationDirectory(archive, "early-backup"), "fund-sources");
}

async function verifyRegistration(quarter: string, archive: string, schedule: ReturnType<typeof calendar>) {
  const scope = loadPublicShadowRegistration(schedule, archive);
  assert.ok(scope.quarterly && scope.quarter === quarter, "A matching quarterly registration is required.");
  const funds = await replayProspectiveFundSources(rosterPath(archive), quarter);
  assert.equal(funds.receipt.mode, "collect");
  assert.equal(funds.sha256, scope.registration.fundRosterReceiptSha256);
  return { scope, funds };
}

export async function registerHostedPublicQuarter(quarter: string, archive: string) {
  const target = resolve(archive);
  const { calendar: schedule, quarter: selected } = quarterSchedule(quarter);
  beforeDecision(Date.now(), selected.decision);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const work = join(target, workDirectory);
  if (!existsSync(work) && !existsSync(join(target, publicShadowQuarterRegistrationFile))) {
    const staged = mkdtempSync(join(target, ".fund-source-"));
    try {
      const candidate = join(staged, workDirectory);
      await collectProspectiveFundSources("collect", quarter, candidate);
      beforeDecision(Date.now(), selected.decision);
      try {
        renameSync(candidate, work);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") || !existsSync(work)) throw error;
      }
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  }
  if (!existsSync(join(target, publicShadowQuarterRegistrationFile))) {
    await registerPublicShadowQuarter(target, work, schedule);
  }
  const { scope, funds } = await verifyRegistration(quarter, target, schedule);
  beforeDecision(Date.now(), scope.decision);
  return { quarter, decision: scope.decision, entry: scope.entry, registrationSha256: sha256(scope.primaryBytes),
    fundRosterReceiptSha256: funds.sha256, funds: funds.receipt.funds.length, archive: target };
}

async function collector(script: string, args: string[], receipt: string) {
  const output = openSync(receipt, "wx", 0o600);
  try {
    const child = spawn(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", script, ...args,
    ], { stdio: ["ignore", output, "inherit"] });
    await new Promise<void>((done, failed) => {
      child.once("error", failed);
      child.once("close", (code, signal) => {
        if (code === 0) done();
        else failed(new Error(`Public preparation collector ${script} failed: ${signal ?? code}.`));
      });
    });
  } finally {
    closeSync(output);
  }
}

export async function collectHostedQuarterlyPreparation(quarter: string, archive: string) {
  const target = resolve(archive);
  const { calendar: schedule, quarter: selected } = quarterSchedule(quarter);
  onDecisionDate(Date.now(), selected.decision);
  const { scope, funds } = await verifyRegistration(quarter, target, schedule);
  const destination = publicPreparationDirectory(target, "early-backup");
  if (publicPreparationAvailable(target, "early-backup")) {
    verifiedPreparationMembers(target, "early-backup", scope, "preparation", Date.now());
    onDecisionDate(Date.now(), scope.decision);
    return { quarter, archive: target, preparationDirectory: destination, fundRosterReceiptSha256: funds.sha256 };
  }
  assert.ok(!existsSync(destination), "An incomplete early preparation already exists.");
  const staging = mkdtempSync(join(target, ".quarterly-preparation-"));
  const root = publicPreparationDirectory(staging, "early-backup");
  const stagedFunds = join(root, "fund-sources");
  mkdirSync(stagedFunds, { recursive: true, mode: 0o700 });
  try {
    copyFileSync(join(target, publicShadowQuarterRegistrationFile), join(staging, publicShadowQuarterRegistrationFile));
    const source = rosterPath(target);
    for (const name of ["receipt.json", ...Object.keys(funds.receipt.sources)]) {
      assert.match(name, /^[a-z0-9][a-z0-9_.-]*$/);
      copyFileSync(join(source, name), join(stagedFunds, name));
    }
    const stagedScope = loadPublicShadowRegistration(schedule, staging);
    assert.equal(sha256(stagedScope.primaryBytes), sha256(scope.primaryBytes));
    const copied = await replayProspectiveFundSources(stagedFunds, quarter);
    assert.equal(copied.sha256, funds.sha256);
    onDecisionDate(Date.now(), scope.decision);
    await collector("scripts/valuation-research-prospective-equity-intake.ts",
      [root, join(root, "equity-ledger.json"), "collect", stagedFunds], join(root, "identity-intake.json"));
    onDecisionDate(Date.now(), scope.decision);
    await collector("scripts/valuation-research-prospective-issuer-catalogs.ts",
      [root, "collect", join(root, "cat-ledger.json")], join(root, "catalog-intake.json"));
    onDecisionDate(Date.now(), scope.decision);
    verifiedPreparationMembers(staging, "early-backup", stagedScope, "preparation", Date.now());
    onDecisionDate(Date.now(), scope.decision);
    try {
      renameSync(root, destination);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") ||
          !publicPreparationAvailable(target, "early-backup")) throw error;
      verifiedPreparationMembers(target, "early-backup", scope, "preparation", Date.now());
      onDecisionDate(Date.now(), scope.decision);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { quarter, archive: target, preparationDirectory: destination, fundRosterReceiptSha256: funds.sha256 };
}

if (import.meta.main) {
  const [command, quarter, archive, ...extra] = process.argv.slice(2);
  assert.ok((command === "register" || command === "prepare") && quarter && archive && !extra.length,
    "Use register or prepare, a quarterly cohort, and a private workspace directory.");
  const result = command === "register" ? await registerHostedPublicQuarter(quarter, archive) :
    await collectHostedQuarterlyPreparation(quarter, archive);
  console.log(JSON.stringify(result));
}
