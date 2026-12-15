import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publishCalendarWatch } from "../scripts/valuation-research-hosted-calendar.ts";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";

const registered = JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8"));
const script = "scripts/valuation-research-exchange-calendar.py";
const python = `
import json, runpy, sys
from pathlib import Path

plan = runpy.run_path(sys.argv[1])["plan_calendar"]
registered = Path("research/valuation/prospective-calendar.json").read_bytes()
# A synthetic publication exercises extension without using future exchange dates as evidence.
rows = [
    ("New Year's Day", "\u2014*", "Monday, January 1"),
    ("Martin Luther King, Jr. Day", "Monday, January 17", "Monday, January 15"),
    ("Washington's Birthday", "Monday, February 21", "Monday, February 19"),
    ("Good Friday", "Friday, April 14", "Friday, March 30"),
    ("Memorial Day", "Monday, May 29", "Monday, May 28"),
    ("Juneteenth National Independence Day", "Monday, June 19", "Tuesday, June 19"),
    ("Independence Day", "Tuesday, July 4**", "Wednesday, July 4**"),
    ("Labor Day", "Monday, September 4", "Monday, September 3"),
    ("Thanksgiving Day", "Thursday, November 23***", "Thursday, November 22***"),
    ("Christmas Day", "Monday, December 25", "Tuesday, December 25"),
]
body = "".join("<tr><th>" + label + "</th><td>" + old + "</td><td>" + new + "</td></tr>" for label, old, new in rows)
source = ("<table><tr><th>Holiday</th><th>2028</th><th>2029</th></tr>" + body + "</table>"
    + "<p>** Each market will close early at 1:00 p.m. (1:15 p.m. for eligible options) on Monday, July 3, 2028, and Tuesday, July 3, 2029.</p>"
    + "<p>*** Each market will close early at 1:00 p.m. on Friday, November 24, 2028, and Friday, November 23, 2029.</p>").encode()
for invalid in (source.replace(b"Friday, November 24, 2028, and ", b""),
                source.replace(b"Monday, January 17", b"Tuesday, January 18")):
    try:
        plan(registered, invalid)
    except ValueError as error:
        assert "changed registered" in str(error), str(error)
    else:
        raise AssertionError("Accepted a change to the registered sessions")
print(json.dumps(plan(registered, source)))
`;

test("renewal proposes new exchange sessions while preserving all registered closing clocks", () => {
  const [receipt, extension] = JSON.parse(execFileSync("python3", ["-c", python, script], { encoding: "utf8" }));
  const before = readProspectiveCalendar(registered);
  const afterward = readProspectiveCalendar(extension);
  assert.equal(receipt.status, "extension-ready");
  assert.equal(afterward.through, "2029-12-31");
  assert.deepEqual(afterward.sessionsBetween(before.from, before.through), before.sessionsBetween(before.from, before.through));
  assert.equal(prospectiveQuarter(afterward, "2028q4").entry.date, "2029-01-02");
  assert.equal(afterward.session("2029-11-23").closeAt, "2029-11-23T18:00:00.000Z");
});


test("hosted watch retains source privately and exposes only replayed review material", async () => {
  const root = mkdtempSync(join(tmpdir(), "amber-calendar-watch-test-"));
  try {
    const archive = join(root, "archive"), output = join(root, "output");
    const build = python.replace('plan = runpy.run_path(sys.argv[1])["plan_calendar"]',
      'module = runpy.run_path(sys.argv[1])\nplan = module["plan_calendar"]')
      .replace('print(json.dumps(plan(registered, source)))', 'module["archive_calendar"](Path(sys.argv[2]), registered, source)');
    execFileSync("python3", ["-c", build, script, archive]);
    let retained: Buffer | undefined;
    const result = await publishCalendarWatch(archive, "research/valuation/prospective-calendar.json", output,
      async (raw) => { retained = raw; return sha256(raw); });
    assert.equal(result.status, "extension-ready");
    assert.equal(result.sourceSha256, sha256(retained!));
    assert.deepEqual(readdirSync(output).sort(), ["proposed-calendar.json", "receipt.json"]);
    assert.equal(sha256(readFileSync(join(output, "proposed-calendar.json"))), result.proposedCalendarSha256);
    assert.equal(JSON.parse(readFileSync(join(output, "receipt.json"), "utf8")).archive, undefined);
    writeFileSync(join(archive, "nyse.html"), "tampered");
    await assert.rejects(publishCalendarWatch(archive, "research/valuation/prospective-calendar.json", join(root, "bad"),
      async (raw) => sha256(raw)));
  } finally { rmSync(root, { force: true, recursive: true }); }
});
