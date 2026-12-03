import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

type Slot = Partial<Record<"Minute" | "Hour" | "Day" | "Month" | "Weekday", number>>;
type Job = {
  Label: string;
  ProgramArguments: string[];
  WorkingDirectory: string;
  EnvironmentVariables?: Record<string, string>;
  StartCalendarInterval: Slot | Slot[];
  RunAtLoad?: boolean;
  StandardOutPath: string;
  StandardErrorPath: string;
};
const minute = 60_000;

function matches(slot: Slot, clock: Date) {
  const { Minute, Hour, Day, Month, Weekday } = slot;
  const date = Day === undefined || clock.getDate() === Day;
  const weekday = Weekday === undefined || clock.getDay() === Weekday % 7;
  const dayMatches = Day !== undefined && Weekday !== undefined ? date || weekday : date && weekday;
  return (Minute === undefined || clock.getMinutes() === Minute) &&
    (Hour === undefined || clock.getHours() === Hour) &&
    (Month === undefined || clock.getMonth() + 1 === Month) && dayMatches;
}

export function scheduledAmberJobs(jobs: readonly Job[], last: Readonly<Record<string, number>>, now: number) {
  const end = Math.floor(now / minute) * minute;
  return jobs.filter((job) => {
    if (last[job.Label] === undefined && job.RunAtLoad) return true;
    const slots = Array.isArray(job.StartCalendarInterval) ? job.StartCalendarInterval : [job.StartCalendarInterval];
    // Coalesce missed intervals after sleep into one run per job, against its current research clock.
    const start = Math.min(last[job.Label] ?? end - minute, end - minute);
    if (last[job.Label] === end) return false;
    for (let tick = start + minute; tick <= end; tick += minute) {
      if (slots.some((slot) => matches(slot, new Date(tick)))) return true;
    }
    return false;
  });
}

async function launch(job: Job) {
  const [command, ...arguments_] = job.ProgramArguments;
  const logs: number[] = [];
  try {
    logs.push(openSync(job.StandardOutPath, "a", 0o600));
    logs.push(openSync(job.StandardErrorPath, "a", 0o600));
    const child = spawn(command, arguments_, {
      cwd: job.WorkingDirectory, env: { ...process.env, ...job.EnvironmentVariables },
      detached: true, stdio: ["ignore", logs[0], logs[1]],
    });
    await new Promise<void>((ready, failed) => {
      child.once("spawn", ready);
      child.once("error", failed);
    });
    child.unref();
  } finally {
    for (const fd of logs) closeSync(fd);
  }
}

if (import.meta.main) {
  const [configPath, cursorPath, mode] = process.argv.slice(2);
  assert.ok(configPath && cursorPath && (mode === undefined || mode === "plan"));
  process.title = "Amber Valuation Research";
  const jobs = JSON.parse(readFileSync(configPath, "utf8")) as Job[];
  assert.ok(jobs.length && new Set(jobs.map(({ Label }) => Label)).size === jobs.length);
  const cursor = resolve(cursorPath);
  const last: Record<string, number> = existsSync(cursor) ? JSON.parse(readFileSync(cursor, "utf8")) : {};
  const now = Date.now();
  const due = scheduledAmberJobs(jobs, last, now);
  if (mode === "plan") {
    console.log(JSON.stringify({ jobs: jobs.length, due: due.map(({ Label }) => Label) }));
  } else {
    const end = Math.floor(now / minute) * minute;
    const failed = new Set<string>();
    await Promise.all(due.map(async (job) => {
      try {
        await launch(job);
      } catch (error) {
        failed.add(job.Label);
        console.error(job.Label, (error as Error).message);
      }
    }));
    for (const job of jobs) if (!failed.has(job.Label)) last[job.Label] = end;
    const staged = cursor + ".next";
    writeFileSync(staged, JSON.stringify(last) + "\n", { mode: 0o600 });
    renameSync(staged, cursor);
    if (due.length) console.log(JSON.stringify({ checkedAt: new Date(now).toISOString(),
      started: due.filter(({ Label }) => !failed.has(Label)).map(({ Label }) => Label), failed: [...failed] }));
    if (failed.size) process.exitCode = 1;
  }
}
