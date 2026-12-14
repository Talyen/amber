import assert from "node:assert/strict";
import { test } from "node:test";
import { sundaySignalWindow } from "../scripts/send-sunday-signal.ts";

test("delayed Monday delivery keeps Sunday's issue, filing period and signup cutoff", () => {
  const issue = {
    issueDate: "2026-12-13",
    since: "2026-12-06",
    signupCutoff: "2026-12-13T16:00:00Z",
  };
  for (const time of ["2026-12-13T16:00Z", "2026-12-14T06:31:55Z", "2026-12-14T15:59:59.999Z"]) {
    assert.deepEqual(sundaySignalWindow(new Date(time)), issue);
  }
});

test("live delivery rejects early and stale runs while previews still target the upcoming Sunday", () => {
  for (const time of ["2026-12-13T15:59:59Z", "2026-12-14T16:00Z", "2026-12-15T06:31Z"]) {
    assert.throws(() => sundaySignalWindow(new Date(time)), /Sunday Signal delivery/);
  }
  assert.equal(sundaySignalWindow(new Date("2026-12-14T06:31Z"), true).issueDate, "2026-12-20");
});
