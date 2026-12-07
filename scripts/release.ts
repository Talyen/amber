import { execFileSync } from "node:child_process";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const scope = "talyen-s-projects";

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function approvedRevision(): string {
  if (git("status", "--porcelain")) throw new Error("Commit or set aside local edits before releasing Amber.");
  return git("rev-parse", "HEAD");
}

/** Migrates production and deploys the checked-out commit. A lock keeps two releases from overlapping. */
function release() {
  if (process.argv.length > 2) throw new Error("Usage: pnpm release");
  const commit = approvedRevision();
  const lockPath = join(git("rev-parse", "--path-format=absolute", "--git-common-dir"), "amber-release.lock");
  const lock = openSync(lockPath, "wx");
  try {
    execFileSync("pnpm", ["db:migrate:production"], { stdio: "inherit" });
    if (approvedRevision() !== commit) throw new Error("The checked-out commit changed during migration.");
    execFileSync("vercel", [
      "--prod", "--project", "amber", "--scope", scope, "--yes", "--non-interactive",
    ], { stdio: "inherit" });
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

release();
