import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/valuation-refresh.yml", import.meta.url), "utf8");
const step = workflow.split("- name: Refresh product caches\n")[1]?.split(/\n {6}(?:- name:|#)/)[0];
const script = step?.split("run: |\n")[1]?.replace(/^ {10}/gm, "");

/** Run the workflow step against a site whose region holds the old snapshot until `freshAt` seconds. */
function refresh(freshAt: number, event: "workflow_run" | "workflow_dispatch" = "workflow_run") {
  assert.ok(script, "The refresh step must exist.");
  const directory = mkdtempSync(join(tmpdir(), "amber-refresh-"));
  try {
    writeFileSync(join(directory, "latest.json"), "{}");
    // Sleeping advances the clock. A purge makes Amber keep whichever copy its region holds then.
    const stubs = `
      SECONDS=0; served=old
      sleep() { SECONDS=$((SECONDS + $1)); }
      sha256sum() { echo "new  $1"; }
      jq() { [ "$served" = new ]; }
      node() { [ "$served" = new ]; }
      curl() {
        case "$*" in
          *api/revalidate*)
            if (( SECONDS >= ${freshAt} )); then served=new; fi
            echo "PURGE $SECONDS \${!#}" >&2 ;;
        esac
      }
    `;
    const result = spawnSync("bash", ["-e", "-c", stubs + script], {
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: directory, REVALIDATE_SECRET: "test", AMBER_PROD_URL: "https://amber.test",
        EVENT_NAME: event, CONTENT_CHANGED: "true" },
    });
    return { status: result.status, purges: result.stderr.split("\n").filter((line) => line.startsWith("PURGE")) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a refresh that converges purges the site once", () => {
  const { status, purges } = refresh(0);
  assert.equal(status, 0);
  assert.deepEqual(purges, ['PURGE 0 {"scope":"all","skipUniverse":true}']);
});

for (const event of ["workflow_run", "workflow_dispatch"] as const) {
  test(`a ${event} refresh replaces an old copy that outlived the first purge`, () => {
    const { status, purges } = refresh(300, event);
    assert.equal(status, 0);
    assert.equal(purges.length, 2);
    assert.match(purges[1], /^PURGE 3[3-5]\d \{"scope":"valuations"\}$/);
  });
}

test("a site that never serves the new snapshot still fails the refresh", () => {
  assert.equal(refresh(Number.MAX_SAFE_INTEGER).status, 1);
});
