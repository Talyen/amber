import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tempDir } from "./helpers/temp-dir.ts";
import { join, resolve } from "node:path";
import test from "node:test";
import { approvedRevision, assertIncludesMain } from "../scripts/release.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("approvedRevision requires a clean checkout of a commit pushed to origin", (t) => {
  const root = tempDir(t, "amber-release-test-");
  const remoteDir = join(root, "remote.git");
  const workDir = join(root, "work");
  git(root, "init", "--bare", remoteDir);
  git(root, "clone", remoteDir, workDir);
  git(workDir, "config", "user.email", "test@amberstocks.com");
  git(workDir, "config", "user.name", "Amber Test");

  writeFileSync(join(workDir, "README.md"), "v1\n");
  git(workDir, "add", "README.md");
  git(workDir, "commit", "-m", "initial commit");
  const firstCommit = git(workDir, "rev-parse", "HEAD");

  assert.throws(
    () => approvedRevision({ cwd: workDir }),
    /has not been pushed to origin/
  );

  git(workDir, "push", "-u", "origin", "HEAD");
  assert.equal(approvedRevision({ cwd: workDir }), firstCommit);

  writeFileSync(join(workDir, "README.md"), "v1 dirty\n");
  assert.throws(
    () => approvedRevision({ cwd: workDir }),
    /Commit or set aside local edits/
  );

  git(workDir, "add", "README.md");
  git(workDir, "commit", "-m", "unpushed local commit");
  assert.throws(
    () => approvedRevision({ cwd: workDir }),
    /has not been pushed to origin/
  );

  const secondCommit = git(workDir, "rev-parse", "HEAD");
  git(workDir, "push", "origin", "HEAD");
  assert.equal(approvedRevision({ cwd: workDir }), secondCommit);
});

test("assertIncludesMain rejects a pushed commit that is behind origin/main", (t) => {
  const root = tempDir(t, "amber-release-main-");
  const workDir = join(root, "work");
  git(root, "init", "--bare", "remote.git");
  git(root, "clone", join(root, "remote.git"), workDir);
  git(workDir, "config", "user.email", "test@amberstocks.com");
  git(workDir, "config", "user.name", "Amber Test");
  git(workDir, "checkout", "-b", "main");
  git(workDir, "commit", "--allow-empty", "-m", "first");
  git(workDir, "commit", "--allow-empty", "-m", "second");
  git(workDir, "push", "origin", "main");
  assertIncludesMain({ cwd: workDir });

  git(workDir, "checkout", "--detach", "HEAD~1");
  approvedRevision({ cwd: workDir });
  assert.throws(() => assertIncludesMain({ cwd: workDir }), /missing 1 commit from origin\/main/);
});

test("release holds the lock through migration and deployment and stops on failure or a changed revision", (t) => {
  // Only fixture executables are reachable. No inherited credentials or real remote.
  const cwd = tempDir(t, "amber-release-cli-");
  const lock = join(cwd, "amber-release.lock");
  const log = join(cwd, "commands");
  function command(name: string, body: string) {
    writeFileSync(join(cwd, name), "#!/bin/sh\n" + body, { mode: 0o755 });
  }
  command("git", `
    case "$1" in
      status|fetch) exit 0 ;;
      branch) echo origin/main ;;
      rev-list) if [ "$CASE" = behind ]; then echo 2; else echo 0; fi ;;
      rev-parse)
        if [ "$2" != HEAD ]; then echo "$PWD"
        elif [ "$CASE" = changed ] && [ -s commands ]; then echo changed
        else echo approved
        fi ;;
      *) exit 1 ;;
    esac`);
  command("pnpm", `
    test -f amber-release.lock || exit 1
    echo "$*" >> commands
    test "$CASE" != failed`);
  command("vercel", `
    test -f amber-release.lock || exit 1
    echo "vercel $*" >> commands`);

  function run(mode: string) {
    writeFileSync(log, "");
    const result = spawnSync(process.execPath, [resolve("scripts/release.ts")], {
      cwd, env: { NODE_ENV: "test", PATH: cwd, CASE: mode }, encoding: "utf8",
    });
    assert.equal(result.status, mode === "success" ? 0 : 1, result.stderr);
    return readFileSync(log, "utf8").trim();
  }
  writeFileSync(lock, "other release");
  assert.equal(run("busy"), "");
  assert.equal(readFileSync(lock, "utf8"), "other release");
  unlinkSync(lock);
  assert.equal(run("behind"), "");
  assert.equal(existsSync(lock), false);
  for (const mode of ["failed", "changed"]) {
    assert.equal(run(mode), "db:migrate:production");
    assert.equal(existsSync(lock), false);
  }
  const [migration, deploy] = run("success").split("\n");
  assert.equal(migration, "db:migrate:production");
  assert.match(deploy, /^vercel .*--prod\b/);
  assert.match(deploy, /--project amber\b/);
  assert.match(deploy, /--scope talyen-s-projects\b/);
  assert.equal(existsSync(lock), false);
});
