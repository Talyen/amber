/** Reserve one set of frozen company forecasts when its independent outcome window is opened. */
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { outcomeScope } from "./valuation-research-company-outcome-cohorts.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

const digest = /^[a-f0-9]{64}$/;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");

function directory(store: string, cohort: string) {
  outcomeScope(cohort, false);
  return join(store, "company-confirmations", cohort);
}

// Use an exclusive link so simultaneous reviewers keep the same first record.
function keepFirst(folder: string, file: string, bytes: Buffer) {
  mkdirSync(folder, { mode: 0o700, recursive: true });
  const temporary = mkdtempSync(join(folder, ".confirmation-"));
  const candidate = join(temporary, "record");
  const path = join(folder, file);
  try {
    writeFileSync(candidate, bytes, { flag: "wx", mode: 0o600 });
    try { linkSync(candidate, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return readFileSync(path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function readCompanyConfirmation(raw: Buffer, cohort: string) {
  const { identity, closeAt } = outcomeScope(cohort, false);
  const opening = JSON.parse(raw.toString("utf8")) as { version: number; cohort: string; identity: typeof identity;
    closeAt: string; openedAt: string; inputs: Record<string, string> };
  assert.equal(opening.version, 1);
  assert.equal(opening.cohort, cohort);
  assert.deepEqual(opening.identity, identity);
  assert.equal(opening.closeAt, closeAt);
  const opened = Date.parse(opening.openedAt);
  assert.ok(opened > Date.parse(closeAt) && opened <= Date.now(), "Invalid first opening of the confirmation window.");
  assert.match(opening.inputs["forecast.json"], digest);
  assert.match(opening.inputs["forward-decision-registration"], digest);
  for (const hash of Object.values(opening.inputs)) assert.match(hash, digest);
  return opening;
}

export function openCompanyConfirmation(store: string, cohort: string, inputs: Record<string, string>) {
  const { identity, closeAt } = outcomeScope(cohort, false);
  const now = Date.now();
  assert.ok(now > Date.parse(closeAt), "The registered outcome close has not passed.");
  const bytes = encode({ version: 1, cohort, identity, closeAt, openedAt: new Date(now).toISOString(), inputs });
  readCompanyConfirmation(bytes, cohort);
  const retained = keepFirst(directory(store, cohort), "opening.json", bytes);
  const opening = readCompanyConfirmation(retained, cohort);
  assert.deepEqual(opening.inputs, inputs, "This cohort was already opened with a different set of registered inputs.");
  return sha256(retained);
}

export function companyConfirmationOpening(store: string, cohort: string) {
  const raw = readFileSync(join(directory(store, cohort), "opening.json"));
  readCompanyConfirmation(raw, cohort);
  return raw;
}

function firstScore(raw: Buffer, openingSha256: string) {
  const first = JSON.parse(raw.toString("utf8")) as { openingSha256: string; receiptSha256: string };
  assert.equal(first.openingSha256, openingSha256);
  assert.match(first.receiptSha256, digest);
  return first.receiptSha256;
}

export function firstCompanyConfirmationScore(store: string, cohort: string, openingSha256: string) {
  try {
    return firstScore(readFileSync(join(directory(store, cohort), "first-score.json")), openingSha256);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function recordFirstCompanyConfirmationScore(store: string, cohort: string, openingSha256: string, receiptSha256: string) {
  assert.match(receiptSha256, digest);
  assert.equal(sha256(companyConfirmationOpening(store, cohort)), openingSha256);
  const file = keepFirst(directory(store, cohort), "first-score.json", encode({ openingSha256, receiptSha256 }));
  return firstScore(file, openingSha256);
}
