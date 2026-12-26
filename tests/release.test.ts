import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approvedRevision } from "../scripts/release.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("approvedRevision requires a clean checkout of a commit pushed to origin", () => {
  const root = mkdtempSync(join(tmpdir(), "amber-release-test-"));
  const remoteDir = join(root, "remote.git");
  const workDir = join(root, "work");
  try {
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release script targets the production Vercel project and runs migrations under a lock", () => {
  const source = readFileSync(new URL("../scripts/release.ts", import.meta.url), "utf8");
  assert.match(source, /const scope = "talyen-s-projects"/);
  assert.match(source, /"--prod", "--project", "amber", "--scope", scope/);
  assert.match(source, /amber-release\.lock/);
  assert.match(source, /db:migrate:production/);
});
