import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { prospectiveQuarter, readProspectiveCalendar, type ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import {
  collectProspectiveFundSources, FundRosterUnavailable, priorFundReportDate,
} from "./valuation-research-prospective-fund-sources.ts";
import { publicPreparationAvailable, publicPreparationWindow } from "./valuation-research-public-shadow-preparation.ts";
import { publicShadowQuarterRegistrationFile, registerPublicShadowQuarter } from "./valuation-research-public-shadow-registration.ts";
import { packHostedPublicPreparation, validateHostedPublicPreparation } from "./valuation-research-public-hosted-bundle.ts";
import { loadHostedPublicPreparation, saveHostedPublicPreparation } from "./valuation-research-public-preparation-store.ts";

const hour = 3_600_000;
const day = hour * 24;
const halfHour = hour / 2;
const calendarPath = "research/valuation/prospective-calendar.json";
// December 2026 is already owned by its dedicated capture job.
const firstRecurringQuarter = "2027q1";

type Calendar = ReturnType<typeof readProspectiveCalendar>;
type Readiness = {
  funds: boolean; registered: boolean; prepared: boolean; backupPrepared: boolean; frozen: boolean;
  entryComplete: boolean; missed: boolean; reviewed: boolean;
};
type Action = { phase: "register" | "prepare" | "freeze" | "entry" | "missed" | "review"; slot: string };

export function scheduledShadowAction(quarter: ProspectiveQuarter, now: number, reviewDays: number, state: Readiness): Action | null {
  const decision = Date.parse(quarter.decision.closeAt);
  const entry = Date.parse(quarter.entry.closeAt);
  const exchangeDay = exchangeDate(now);
  if (now > decision + reviewDays * day) {
    return state.reviewed ? null : { phase: "review", slot: exchangeDay };
  }
  if (now < decision) {
    if (!state.registered) {
      if (!state.funds && Date.parse(exchangeDay) < Date.parse(priorFundReportDate(quarter.id)) + 40 * day) return null;
      const slot = exchangeDay === quarter.decision.date ? String(Math.floor(now / halfHour)) :
        now >= decision - 5 * day ? String(Math.floor(now / (4 * hour))) : exchangeDay;
      return { phase: "register", slot };
    }
    if (exchangeDay !== quarter.decision.date || state.prepared) return null;
    const slot = String(Math.floor(now / halfHour));
    if (now >= decision - publicPreparationWindow) return { phase: "prepare", slot };
    return state.backupPrepared ? null : { phase: "prepare", slot: "backup-" + slot };
  }
  // The freeze starts strictly after the auction. A scheduler tick exactly at the close can retry at its next slot.
  if (now === decision) return null;
  if ((!state.prepared && !state.backupPrepared) || (now >= entry && !state.frozen)) {
    return state.missed ? null : { phase: "missed", slot: "decision" };
  }
  if (now < entry) {
    if (state.frozen) return null;
    const nearEntry = now >= entry - 2 * hour;
    const interval = nearEntry ? halfHour : now < decision + 6 * hour ? 2 * hour : 8 * hour;
    const anchor = nearEntry ? entry - 2 * hour : decision;
    return { phase: "freeze", slot: `${interval}-${Math.floor((now - anchor) / interval)}` };
  }
  if (state.entryComplete) return null;
  const slot = now < entry + 6 * hour ? String(Math.floor((now - entry) / (2 * hour))) : exchangeDay;
  return { phase: "entry", slot };
}

export function scheduledSharedShadowAction(quarter: ProspectiveQuarter, now: number, reviewDays: number, state: Readiness) {
  const decision = Date.parse(quarter.decision.closeAt);
  if (now <= decision || now > decision + reviewDays * day) return scheduledShadowAction(quarter, now, reviewDays, state);
  return scheduledShadowAction(quarter, now, reviewDays, {
    ...state, prepared: true, backupPrepared: true, frozen: now >= Date.parse(quarter.entry.closeAt), missed: false,
  });
}

type StoredPreparation = { sha256: string; bytes: Buffer };
type PreparationOperations = {
  load: () => Promise<StoredPreparation | null>;
  build: () => Buffer;
  save: (bytes: Buffer) => Promise<{ status: string; sha256: string }>;
  validate: (stored: StoredPreparation) => void;
};

export async function commitSharedPreparation(operations: PreparationOperations) {
  const existing = await operations.load();
  if (existing) {
    operations.validate(existing);
    return { status: "shared-preparation-authoritative", sha256: existing.sha256 };
  }
  const bytes = operations.build();
  try {
    const saved = await operations.save(bytes);
    return { status: saved.status, sha256: saved.sha256 };
  } catch (error) {
    const winner = await operations.load();
    if (!winner) throw error;
    operations.validate(winner);
    return { status: "shared-preparation-authoritative", sha256: winner.sha256 };
  }
}

function possibleQuarters(now: number) {
  const [year, month] = exchangeDate(now).split("-").map(Number);
  const index = Math.floor((month - 1) / 3);
  return [`${year - (index === 0 ? 1 : 0)}q${index || 4}`, `${year}q${index + 1}`].filter((id) => id >= firstRecurringQuarter);
}

function files(root: string, id: string) {
  const archive = join(root, `prospective-quarterly-live-${id}`);
  const funds = join(root, "prospective-quarterly-fund-rosters", id);
  const reports = join(archive, "scheduler");
  return { archive, funds, reports };
}

function readiness({ archive, funds, reports }: ReturnType<typeof files>): Readiness {
  return {
    funds: existsSync(join(funds, "receipt.json")),
    registered: existsSync(join(archive, publicShadowQuarterRegistrationFile)),
    prepared: publicPreparationAvailable(archive, "regular"),
    backupPrepared: publicPreparationAvailable(archive, "early-backup"),
    frozen: existsSync(join(archive, "decision", "steps", "forecast", "decision-forecast-intake.json")),
    entryComplete: existsSync(join(reports, "entry-complete.json")),
    missed: existsSync(join(reports, "missed.json")),
    reviewed: existsSync(join(reports, "review.json")),
  };
}

type CaptureReport = { status: string };

function saveReceipt(path: string, receipt: unknown) {
  const temporary = mkdtempSync(join(dirname(path), ".receipt-"));
  try {
    const staged = join(temporary, "receipt.json");
    writeFileSync(staged, encode(receipt), { flag: "wx", mode: 0o600 });
    linkSync(staged, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function capture(archive: string, funds: string, mode: "capture" | "prepare-registered" | "status"): CaptureReport[] {
  const outcome = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    "scripts/valuation-research-public-shadow.ts", mode, archive, funds], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  if (outcome.error) throw outcome.error;
  if (outcome.stderr) process.stderr.write(outcome.stderr);
  if (outcome.status !== 0) {
    if (outcome.stdout) process.stdout.write(outcome.stdout);
    throw new Error(`Public shadow ${mode} exited with ${outcome.status ?? outcome.signal}.`);
  }
  return outcome.stdout.split("\n").flatMap((line) => {
    try {
      const message = JSON.parse(line);
      return message && typeof message.status === "string" ? [message as CaptureReport] : [];
    } catch {
      return [];
    }
  });
}

function sharedCapture(quarter: string, archive: string, funds: string): CaptureReport[] {
  const outcome = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    "scripts/valuation-research-public-hosted-capture.ts", "run", archive, funds, "--quarter", quarter], {
    encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 45 * 60_000,
  });
  if (outcome.error) throw outcome.error;
  const receipts = outcome.stdout.split("\n").flatMap((line) => {
    try {
      const message = JSON.parse(line);
      return message && typeof message.status === "string" ? [message as CaptureReport] : [];
    } catch {
      return [];
    }
  });
  if (outcome.status !== 0) throw new Error(`Shared public capture exited with ${outcome.status ?? outcome.signal}.`);
  return receipts;
}

function statusFunds(archive: string, funds: string, shared: boolean) {
  if (!shared || !existsSync(join(archive, ".shared-public-capture.json"))) return funds;
  const registration = JSON.parse(readFileSync(join(archive, publicShadowQuarterRegistrationFile), "utf8")) as {
    primary: { fundRosterReceiptSha256: string };
  };
  for (const basis of ["decision", "decision-backup"]) {
    const mirrored = join(archive, basis, "fund-sources");
    const receipt = join(mirrored, "receipt.json");
    if (existsSync(receipt) && sha256(readFileSync(receipt)) === registration.primary.fundRosterReceiptSha256) return mirrored;
  }
  throw new Error("The mirrored public capture is missing its registered fund sources.");
}

export function sharedPreparationPublishWindow(quarter: ProspectiveQuarter, now: number) {
  return exchangeDate(now) >= quarter.decision.date && now < Date.parse(quarter.entry.closeAt);
}

async function publishLocalPreparation(quarter: ProspectiveQuarter, archive: string, reports: string) {
  const now = Date.now();
  if (!sharedPreparationPublishWindow(quarter, now)) return;
  const basis = publicPreparationAvailable(archive, "regular") ? "regular" :
    publicPreparationAvailable(archive, "early-backup") ? "early-backup" : null;
  if (!basis) return;
  mkdirSync(reports, { recursive: true, mode: 0o700 });
  const path = join(reports, "shared-preparation.json");
  if (existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, "utf8")) as { quarter: string; sha256: string };
    assert.equal(saved.quarter, quarter.id);
    assert.match(saved.sha256, /^[a-f0-9]{64}$/);
    return;
  }
  const result = await commitSharedPreparation({
    load: () => loadHostedPublicPreparation(quarter.id),
    build: () => packHostedPublicPreparation(quarter.id, archive, basis),
    save: (bytes) => {
      assert.ok(sharedPreparationPublishWindow(quarter, Date.now()), "The shared preparation must be published before the entry close.");
      return saveHostedPublicPreparation(quarter.id, bytes);
    },
    validate: ({ bytes }) => validateHostedPublicPreparation(quarter.id, bytes),
  });
  saveReceipt(path, { quarter: quarter.id, ...result, checkedAt: new Date(Date.now()).toISOString() });
  console.log(JSON.stringify({ quarter: quarter.id, ...result }));
}

async function tick(calendar: Calendar, quarter: ProspectiveQuarter, root: string, reviewDays: number, shared: boolean) {
  const paths = files(root, quarter.id);
  const { archive, funds, reports } = paths;
  const now = Date.now();
  const state = readiness(paths);
  if (shared) await publishLocalPreparation(quarter, archive, reports);
  const sharedState = state.entryComplete && !existsSync(join(archive, ".shared-public-capture.json"))
    ? { ...state, entryComplete: false } : state;
  const action = shared ? scheduledSharedShadowAction(quarter, now, reviewDays, sharedState) :
    scheduledShadowAction(quarter, now, reviewDays, state);
  if (!action) return null;
  const attempt = join(reports, `${shared ? "shared-" : ""}${action.phase}-${action.slot}.json`);
  if (existsSync(attempt)) return null;
  mkdirSync(reports, { recursive: true, mode: 0o700 });

  const startedAt = new Date(now).toISOString();
  let result: unknown;
  let terminal: string | undefined;
  try {
    if (action.phase === "register") {
      if (!state.funds) {
        mkdirSync(dirname(funds), { recursive: true, mode: 0o700 });
        await collectProspectiveFundSources("collect", quarter.id, funds);
      }
      const scope = await registerPublicShadowQuarter(archive, funds, calendar);
      result = { status: "registered", decision: scope.decision, entry: scope.entry,
        fundRosterReceiptSha256: scope.registration.fundRosterReceiptSha256,
        ...(scope.roster.largeCap ? { largeCap: scope.roster.largeCap } : {}) };
    } else if (action.phase === "missed") {
      terminal = "missed";
      result = { status: state.registered ? (state.prepared || state.backupPrepared ? "missed-decision-freeze" : "missed-pre-close-preparation") :
        "missed-registration", ...state };
    } else if (action.phase === "review") {
      const sharedReceipts = shared ? sharedCapture(quarter.id, archive, funds) : [];
      if (sharedReceipts.some(({ status }) => status === "capture-running-elsewhere" || status === "waiting-for-hosted-preparation")) return null;
      terminal = "review";
      result = { status: "capture-window-ended", ...state, ...(shared ? { shared: sharedReceipts } : {}),
        capture: existsSync(join(archive, publicShadowQuarterRegistrationFile))
          ? capture(archive, statusFunds(archive, funds, shared), "status") : [] };
    } else {
      const receipts = shared && action.phase !== "prepare" ? sharedCapture(quarter.id, archive, funds) :
        capture(archive, funds, shared ? "prepare-registered" : "capture");
      if (shared && receipts.some(({ status }) => status === "capture-running-elsewhere")) return null;
      if (shared && action.phase === "prepare") await publishLocalPreparation(quarter, archive, reports);
      if (shared && action.phase !== "prepare" && existsSync(join(archive, publicShadowQuarterRegistrationFile))) {
        receipts.push(...capture(archive, statusFunds(archive, funds, shared), "status"));
      }
      if (!shared) assert.ok(receipts.length, "The capture command did not report its status.");
      if (receipts.some(({ status }) => status === "entry-complete")) terminal = "entry-complete";
      result = receipts;
    }
  } catch (error) {
    if (!(error instanceof FundRosterUnavailable)) {
      const message = { quarter: quarter.id, startedAt, ...action, status: "failed", error: (error as Error).message };
      saveReceipt(attempt, message);
      throw error;
    }
    result = { status: "awaiting-fund-filings", reason: error.message };
  }
  const receipt = { quarter: quarter.id, startedAt, finishedAt: new Date().toISOString(), ...action, result };
  if (terminal && (!shared || !existsSync(join(reports, terminal + ".json")))) saveReceipt(join(reports, terminal + ".json"), receipt);
  saveReceipt(attempt, receipt);
  console.log(JSON.stringify(receipt));
  return action.phase;
}

if (import.meta.main) {
  const [mode, path, flag, ...extra] = process.argv.slice(2);
  assert.ok((mode === "plan" || mode === "tick") && path && !extra.length &&
    (flag === undefined || flag === "--shared-archive"), "Use <plan|tick> with the private archive root and optional --shared-archive.");
  const shared = flag === "--shared-archive";
  const root = resolve(path);
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync(calendarPath, "utf8")));
  const { baselineReview: { reviewWithinDays } } = JSON.parse(readFileSync("research/valuation/prospective-registration.json", "utf8"));
  assert.ok(Number.isInteger(reviewWithinDays) && reviewWithinDays > 0);
  const now = Date.now();
  let advances = 0;
  for (const id of possibleQuarters(now)) {
    const year = Number(id.slice(0, 4));
    const month = Number(id.at(-1)) * 3;
    const start = new Date(Date.UTC(year, month - 3, 1)).toISOString().slice(0, 10);
    const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    // The calendar must cover the whole formation quarter and at least one further session.
    if (start < calendar.from || end >= calendar.through) {
      console.log(JSON.stringify({ quarter: id, status: "awaiting-published-exchange-calendar", through: calendar.through }));
      continue;
    }
    let quarter: ProspectiveQuarter;
    try {
      quarter = prospectiveQuarter(calendar, id);
    } catch (error) {
      if (!(error instanceof Error) || !/Exchange schedule does not cover|No scheduled session through/.test(error.message)) throw error;
      console.log(JSON.stringify({ quarter: id, status: "awaiting-published-exchange-calendar", through: calendar.through }));
      continue;
    }
    if (mode === "plan") {
      const state = readiness(files(root, id));
      console.log(JSON.stringify({ quarter, state, action: shared ? scheduledSharedShadowAction(quarter, now, reviewWithinDays, state) :
        scheduledShadowAction(quarter, now, reviewWithinDays, state) }));
    } else {
      const phase = await tick(calendar, quarter, root, reviewWithinDays, shared);
      if (phase) advances++;
      // A roster arriving on the decision day can immediately start the pre-close preparation.
      if (phase === "register" && readiness(files(root, id)).registered && await tick(calendar, quarter, root, reviewWithinDays, shared)) advances++;
    }
  }
  if (advances === 0 && mode === "tick") console.log(JSON.stringify({ status: "waiting-for-next-quarterly-capture" }));
}
