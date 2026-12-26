import { execFileSync } from "node:child_process";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const scope = "talyen-s-projects";

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { encoding: "utf8", cwd }).trim();
}

export function approvedRevision(options?: { cwd?: string; remote?: string }): string {
  const cwd = options?.cwd;
  const remote = options?.remote ?? "origin";
  if (git(["status", "--porcelain"], cwd)) {
    throw new Error("Commit or set aside local edits before releasing Amber.");
  }
  const commit = git(["rev-parse", "HEAD"], cwd);
  git(["fetch", remote, "--quiet"], cwd);
  const remoteBranches = git(["branch", "-r", "--list", `${remote}/*`, "--contains", commit], cwd);
  if (!remoteBranches) {
    throw new Error(`Commit ${commit.slice(0, 12)} has not been pushed to ${remote}. Push it to GitHub before releasing Amber.`);
  }
  return commit;
}

/** Migrates production and deploys the checked-out commit. A lock keeps two releases from overlapping. */
function release() {
  if (process.argv.length > 2) throw new Error("Usage: pnpm release");
  const commit = approvedRevision();
  const lockPath = join(git(["rev-parse", "--path-format=absolute", "--git-common-dir"]), "amber-release.lock");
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) release();
