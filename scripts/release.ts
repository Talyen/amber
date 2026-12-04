import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const scope = "talyen-s-projects";
const domain = "amberstocks.com";
const intervalMs = 60 * 60 * 1000;

function latestDeploymentTime(): number {
  const production = JSON.parse(execFileSync("vercel", [
    "inspect", domain, "--scope", scope, "--json", "--non-interactive",
  ], { encoding: "utf8" })) as {
    name?: string;
    target?: string;
    createdAt?: number;
    aliases?: string[];
  };
  if (production.name !== "amber" || production.target !== "production" ||
      !production.aliases?.includes(domain) || typeof production.createdAt !== "number") {
    throw new Error(`Could not verify the current production deployment for ${scope}/amber.`);
  }
  return production.createdAt;
}

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function approvedRevision(): string {
  if (git("status", "--porcelain")) throw new Error("Commit or set aside local edits before releasing Amber.");
  return git("rev-parse", "HEAD");
}

async function release() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--urgent")) {
    throw new Error("Usage: pnpm release [--urgent]");
  }
  const commit = approvedRevision();
  const lockPath = join(git("rev-parse", "--path-format=absolute", "--git-common-dir"), "amber-release.lock");
  const lock = openSync(lockPath, "wx");
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    let remainingMs = latestDeploymentTime() + intervalMs - Date.now();
    if (args[0] !== "--urgent" && remainingMs > 0) {
      console.log(`Waiting for the next production release window (about ${Math.ceil(remainingMs / 60_000)} minutes).`);
      do {
        await setTimeout(Math.min(remainingMs, 60_000), undefined, { signal: cancellation.signal });
        remainingMs = latestDeploymentTime() + intervalMs - Date.now();
      } while (remainingMs > 0);
    }
    if (approvedRevision() !== commit) throw new Error("The checked-out commit changed while waiting for release.");
    execFileSync("pnpm", ["db:migrate:production"], { stdio: "inherit" });
    if (approvedRevision() !== commit) throw new Error("The checked-out commit changed during migration.");
    execFileSync("vercel", [
      "--prod", "--project", "amber", "--scope", scope, "--yes", "--non-interactive",
    ], { stdio: "inherit" });
  } catch (error) {
    if (!cancellation.signal.aborted) throw error;
    process.exitCode = 130;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

await release();
