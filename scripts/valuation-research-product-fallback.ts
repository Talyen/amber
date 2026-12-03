import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  isClosePreparationTime, isFreezeTime, isPreparationTime, prospectiveQuarter, readProspectiveCalendar,
  type ProspectiveQuarter,
} from "./valuation-research-prospective-clock.ts";

const minute = 60_000;
const day = 24 * 60 * minute;

export function productFallbackPhase(quarter: ProspectiveQuarter, reviewWithinDays: number, now: number) {
  const close = Date.parse(quarter.decision.closeAt);
  const entry = Date.parse(quarter.entry.closeAt);
  const minutesToClose = (close - now) / minute;

  if (isPreparationTime(quarter, now) && minutesToClose <= 32 && minutesToClose > 23) return "prepared";
  // Allow both five-minute ticks at ten and five minutes before the close.
  if (isClosePreparationTime(quarter, now) && minutesToClose <= 13 && minutesToClose > 1) return "prepared-close";
  if (isFreezeTime(quarter, now) && now >= close + 55 * minute && now < entry - 2 * minute) return "decision";
  if (now >= entry + 55 * minute && now <= close + reviewWithinDays * day) return "monitor";
  return null;
}

function loadSchedule(runtime: string) {
  const directory = resolve(runtime, "research/valuation");
  const registration = JSON.parse(readFileSync(resolve(directory, "prospective-registration.json"), "utf8"));
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync(resolve(directory, registration.schedule.calendar), "utf8")));
  const first = prospectiveQuarter(calendar, "2026q4");
  const reviewWithinDays = Number(registration.baselineReview.reviewWithinDays);
  if (Date.parse(first.decision.closeAt) !== Date.parse(registration.schedule.firstFormationClose) ||
      Date.parse(first.entry.closeAt) !== Date.parse(registration.schedule.firstScheduledEntryClose) ||
      !Number.isSafeInteger(reviewWithinDays) || reviewWithinDays <= 0) {
    throw new Error("The fallback capture requires a valid product registration.");
  }
  const last = calendar.sessionsBetween(first.decision.date, calendar.through).at(-1)!;
  const quarters: ProspectiveQuarter[] = [first];
  for (let index = 2027 * 4; ; index++) {
    const year = Math.floor(index / 4);
    const quarter = index % 4 + 1;
    const quarterEnd = new Date(Date.UTC(year, quarter * 3, 0)).toISOString().slice(0, 10);
    if (quarterEnd >= last.date) break;
    quarters.push(prospectiveQuarter(calendar, `${year}q${quarter}`));
  }
  return { quarters, reviewWithinDays };
}

function verifyRuntime(runtime: string, commit: string) {
  const options = { cwd: runtime, encoding: "utf8" as const, timeout: 10_000 };
  if (execFileSync("/usr/bin/git", ["rev-parse", "HEAD"], options).trim() !== commit ||
      execFileSync("/usr/bin/git", ["status", "--porcelain", "--untracked-files=no"], options).trim()) {
    throw new Error("The fallback product runtime differs from its approved checkout.");
  }
}

function runProspective(runtime: string, state: string, command: string[]) {
  const scratch = mkdtempSync(resolve(state, "attempt-"));
  try {
    return spawnSync(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      "scripts/valuation-research-prospective.ts", ...command,
      "--store", resolve(scratch, "objects"), "--ledger", resolve(scratch, "ledger"),
    ], { cwd: runtime, stdio: "inherit", timeout: 15 * minute });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const [command, runtime, pinOrTime, state, ...rest] = process.argv.slice(2);
  if (!runtime || rest.length) throw new Error("Supply a product runtime and use plan, run or fundamentals.");
  if (command === "fundamentals") {
    if (!state || !pinOrTime || !/^[a-f0-9]{40}$/.test(pinOrTime)) {
      throw new Error("Supply fundamentals <runtime> <commit> <state directory>.");
    }
    verifyRuntime(runtime, pinOrTime);
    const collection = runProspective(runtime, state, ["scheduled-fundamentals"]);
    if (collection.status !== 0) {
      throw new Error(`Product filing fallback failed: ${collection.error?.message ?? collection.signal ?? collection.status}.`);
    }
    return;
  }
  const { quarters, reviewWithinDays } = loadSchedule(runtime);
  if (command === "plan" && !state) {
    if (!pinOrTime) {
      console.log(JSON.stringify({ quarters, reviewWithinDays }));
      return;
    }
    const now = Date.parse(pinOrTime);
    if (!Number.isFinite(now)) throw new Error("Supply a valid capture rehearsal instant.");
    console.log(JSON.stringify(quarters.flatMap((quarter) => {
      const phase = productFallbackPhase(quarter, reviewWithinDays, now);
      return phase ? [{ quarter: quarter.id, phase }] : [];
    })));
    return;
  }
  if (command !== "run" || !state || !pinOrTime || !/^[a-f0-9]{40}$/.test(pinOrTime)) {
    throw new Error("Supply run <runtime> <commit> <state directory> for live capture.");
  }

  for (const quarter of quarters) {
    const phase = productFallbackPhase(quarter, reviewWithinDays, Date.now());
    if (!phase) continue;
    const done = resolve(state, `${quarter.id}-${phase}.done`);
    if (existsSync(done)) continue;
    verifyRuntime(runtime, pinOrTime);
    const moduleUrl = pathToFileURL(resolve(runtime, "scripts/valuation-research-archive-store.ts")).href;
    const { listResearchStages } = await import(moduleUrl) as typeof import("./valuation-research-archive-store.ts");
    const stages = await listResearchStages(quarter.id);
    if (stages.has(phase)) {
      writeFileSync(done, new Date().toISOString() + "\n", { flag: "wx" });
      console.log(JSON.stringify({ quarter: quarter.id, phase, result: "already archived" }));
      continue;
    }
    if (productFallbackPhase(quarter, reviewWithinDays, Date.now()) !== phase) continue;
    const capture = runProspective(runtime, state, ["scheduled", quarter.id]);
    if (!(await listResearchStages(quarter.id)).has(phase)) {
      throw new Error(`The fallback ${phase} stage for ${quarter.id} is still missing (runner exit ${capture.status ?? "unavailable"}).`);
    }
    writeFileSync(done, new Date().toISOString() + "\n", { flag: "wx" });
    console.log(JSON.stringify({ quarter: quarter.id, phase, result: "archive confirmed" }));
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "The product fallback failed.");
    process.exitCode = 1;
  });
}
