import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("repository text contains no middle dots or em dashes", () => {
  // Include new files locally and skip binary files and ignored build output.
  const scan = spawnSync("git", [
    "grep", "--untracked", "--exclude-standard", "-InoF", "-e", "\u00b7", "-e", "\u2014", "--", ".",
  ], { encoding: "utf8" });
  if (scan.error) throw scan.error;
  assert.equal(scan.status, 1, scan.status === 0
    ? "Remove middle dots and em dashes from these lines:\n" + scan.stdout
    : scan.stderr);
});
