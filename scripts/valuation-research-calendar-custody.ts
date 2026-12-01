import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";

const calendarFile = "research/valuation/prospective-calendar.json";
const custodyDirectory = "research/valuation/calendar-custody";
export const initialCalendarSha256 = "7398e1f48177965ea9cc866aff88a2f130052a73514b485d81d13490a44bf878";

/** Recover only an independently retained calendar whose entire session history the trusted calendar preserves. */
export function retainedCalendar(expected: string, currentBytes: Buffer = readFileSync(calendarFile), encoded?: string): Buffer {
  assert.match(expected, /^[a-f0-9]{64}$/, "Invalid retained calendar hash.");
  let embedded: Buffer | undefined;
  if (encoded !== undefined) {
    assert.equal(typeof encoded, "string", "Invalid embedded calendar.");
    embedded = Buffer.from(encoded, "base64");
    assert.equal(embedded.toString("base64"), encoded, "Invalid embedded calendar encoding.");
    assert.equal(sha256(embedded), expected, "Embedded calendar bytes do not match the original hash.");
  }
  if (sha256(currentBytes) === expected) return currentBytes;
  let bytes = embedded;
  if (!bytes) {
    try { bytes = readFileSync(join(custodyDirectory, `${expected}.json`)); }
    catch { throw new Error(`The registered calendar ${expected} is not retained.`); }
  }
  assert.equal(sha256(bytes), expected, "Retained calendar bytes do not match the original hash.");
  const original = readProspectiveCalendar(JSON.parse(bytes.toString("utf8")));
  const current = readProspectiveCalendar(JSON.parse(currentBytes.toString("utf8")));
  assert.ok(current.from <= original.from && current.through > original.through,
    "The current calendar must extend the retained calendar.");
  assert.deepEqual(current.sessionsBetween(original.from, original.through), original.sessionsBetween(original.from, original.through),
    "An extension must preserve every registered exchange session.");
  return bytes;
}
