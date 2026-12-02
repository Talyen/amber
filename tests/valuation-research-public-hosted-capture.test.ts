import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureClosureIssue, publicHostedCapturePhase, runPublicCaptureProcess } from "../scripts/valuation-research-public-hosted-capture.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { loadPublicShadowRegistration } from "../scripts/valuation-research-public-shadow-registration.ts";

test("the hosted capture uses the registered decision, entry, and first review boundaries", () => {
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const scope = loadPublicShadowRegistration(calendar);
  const phase = (instant: string) => publicHostedCapturePhase(scope, 15, Date.parse(instant));
  assert.equal(phase("2026-12-31T04:59:59.999Z"), null);
  assert.equal(phase("2026-12-31T05:00:00.000Z"), "prepare");
  assert.equal(phase("2026-12-31T20:59:59.999Z"), "prepare");
  assert.equal(phase(scope.decision.closeAt), null);
  assert.equal(phase("2026-12-31T21:00:00.001Z"), "decision");
  assert.equal(phase("2027-01-04T20:59:59.999Z"), "decision");
  assert.equal(phase(scope.entry.closeAt), null);
  assert.equal(phase("2027-01-04T21:00:00.001Z"), "entry");
  assert.equal(phase("2027-01-15T21:00:00.000Z"), "entry");
  assert.equal(phase("2027-01-15T21:00:00.001Z"), "closure");
  assert.equal(phase("2027-01-16T00:00:00.000Z"), null);
  const localPhase = (instant: string) => publicHostedCapturePhase(scope, 15, Date.parse(instant), true);
  assert.equal(localPhase(scope.entry.closeAt), null);
  assert.equal(localPhase("2027-01-15T21:00:00.000Z"), "entry");
  assert.equal(localPhase("2027-01-15T21:00:00.001Z"), "restore");
  assert.equal(localPhase("2027-02-01T21:00:00.000Z"), "restore");
});

test("closure reports a threatened freeze and missing entry evidence only at bounded times", () => {
  const entry = { date: "2027-01-04", closeAt: "2027-01-04T21:00:00Z" };
  const check = (phase: string, time: string, head: Parameters<typeof captureClosureIssue>[3], statuses: string[] = []) =>
    captureClosureIssue(phase, Date.parse(time), entry, head, statuses);
  assert.equal(check("decision", "2027-01-04T18:59:59Z", null), null);
  assert.equal(check("decision", "2027-01-04T19:11:00Z", "decision-attempt"), "decision-freeze-at-risk");
  assert.equal(check("decision", "2027-01-04T19:11:00Z", "decision"), null);
  assert.equal(check("entry", "2027-01-04T22:23:00Z", null), "missed-decision-freeze-window");
  assert.equal(check("entry", "2027-01-05T22:23:00Z", null), null);
  assert.equal(check("entry", "2027-01-05T22:23:00Z", "decision"), null);
  assert.equal(check("closure", "2027-01-15T22:23:00Z", null), "missed-decision-freeze-window");
  assert.equal(check("closure", "2027-01-15T22:23:00Z", "decision"), "missing-entry-evidence");
  assert.equal(check("closure", "2027-01-15T22:23:00Z", "entry", ["entry"]), "missing-entry-attempt");
  assert.equal(check("closure", "2027-01-15T22:23:00Z", "entry", ["entry", "entry-retained"]), null);
  assert.equal(check("closure", "2027-01-15T22:23:00Z", "entry", ["entry-complete"]), null);
});

test("an expired capture stops its collectors before returning retained progress", async () => {
  const temp = mkdtempSync(join(tmpdir(), "amber-public-capture-child-"));
  const late = join(temp, "late-source");
  try {
    const child = await runPublicCaptureProcess("/bin/sh", ["-c",
      '(sleep 2; printf late > "$1") & printf \'{"status":"captured-response"}\\n\'; wait', "capture", late,
    ], process.env, 500);
    assert.deepEqual(child, { receipts: [{ status: "captured-response" }], succeeded: false, timedOut: true });
    assert.equal(existsSync(late), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("a verified partial entry retains its coverage in the capture receipt", async () => {
  const child = await runPublicCaptureProcess(process.execPath, ["-e",
    'console.log(JSON.stringify({status:"entry",best:{entryStates:{filled:3,unresolved:1},inconsistentEntryMarks:0}}))',
  ], process.env, 5000);
  assert.equal(child.succeeded, true);
  assert.deepEqual(child.receipts, [{ status: "entry", best: { entryStates: { filled: 3, unresolved: 1 }, inconsistentEntryMarks: 0 } }]);
});
