import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { restoreHostedPublicDecisionInput, restoreHostedPublicHoldingInput } from "../scripts/valuation-research-hosted-holding-input.ts";
import {
  capturePublicSnapshotManifest, installPublicCaptureBundle, packPublicCaptureBundle, validatePublicCaptureBundle,
} from "../scripts/valuation-research-public-capture-bundle.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const quarter = "2026q4";
const decisionAt = "2026-12-31T21:00:00.000Z";
const observedAt = "2026-12-31T15:00:00.000Z";

function write(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return sha256(data);
}

function json(path: string, value: unknown) {
  return write(path, encode(value));
}

function fixture(root: string, observed: string) {
  const research = join(root, "research/valuation");
  mkdirSync(research, { recursive: true });
  for (const name of ["prospective-calendar.json", "prospective-registration.json",
    "prospective-universe-screen-2026q4.json", "prospective-public-shadow-registration-2026q4.json"]) {
    cpSync(join(repo, "research/valuation", name), join(research, name));
  }
  const archive = join(root, "source");
  const preparation = join(archive, "decision-backup");
  const rosterPath = join(research, "prospective-universe-screen-2026q4.json");
  const roster = JSON.parse(readFileSync(rosterPath, "utf8")) as {
    funds: { ticker: string; indexSha256: string; filingSha256: string }[];
  };
  for (const fund of roster.funds) {
    const name = fund.ticker.toLowerCase();
    fund.indexSha256 = write(join(preparation, `${name}-index.html`), `fixture ${name} index`);
    fund.filingSha256 = write(join(preparation, `${name}-september.xml`), `fixture ${name} filing`);
  }
  const rosterSha = json(rosterPath, roster);
  const registrationPath = join(research, "prospective-public-shadow-registration-2026q4.json");
  const registration = JSON.parse(readFileSync(registrationPath, "utf8"));
  registration.fundRosterReceiptSha256 = rosterSha;
  json(registrationPath, registration);

  const files = ["sec-company-tickers-exchange.json", "2026q3-master.gz", "2026q4-master.gz"];
  const sources = Object.fromEntries(files.map((name) => [name, {
    source: `https://example.test/${name}`, sha256: write(join(preparation, name), `fixture ${name}`),
  }]));
  const deliverySha = json(join(preparation, "identity-source-capture.json"), { observedAt: observed, sources });
  const ledgerSha = json(join(preparation, "equity-ledger.json"), []);
  const identitySha = json(join(preparation, "identity-intake.json"), {
    observedAt: observed, decisionClose: decisionAt, sourceDeliverySha256: deliverySha, ledgerSha256: ledgerSha,
  });
  const cik = "0000000123";
  const name = `CIK${cik}.json`;
  const raw = Buffer.from('{"cik":"123"}');
  const pin = { source: `https://data.sec.gov/submissions/${name}`, observedAt: observed, sha256: sha256(raw) };
  json(join(preparation, "issuer-catalogs", `${name}.pin`), pin);
  write(join(preparation, "issuer-catalogs", `${name}.gz`), gzipSync(raw));
  const catalogSha = json(join(preparation, "cat-ledger.json"), [{ cik, catalog: pin }]);
  json(join(preparation, "catalog-intake.json"), {
    intakeSha256: identitySha, inputLedgerSha256: ledgerSha, outputLedgerSha256: catalogSha, archivedCatalogs: 1,
  });
  return archive;
}

test("capture deltas restore the frozen cohort and preserve verified prior evidence", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "amber-public-capture-test-"));
  const previous = process.cwd();
  t.after(() => { process.chdir(previous); rmSync(directory, { recursive: true, force: true }); });
  let now = Date.parse("2026-12-31T21:10:00.000Z");
  t.mock.method(Date, "now", () => now);
  const source = fixture(directory, observedAt);
  process.chdir(directory);

  const packedAttempt = packPublicCaptureBundle(quarter, source, "decision-attempt");
  const legacy = (bytes: Buffer) => {
    const envelope = JSON.parse(gunzipSync(bytes).toString("utf8"));
    delete envelope.calendarData;
    return gzipSync(Buffer.from(encode(envelope)));
  };
  const attempt = legacy(packedAttempt);
  const firstProof = validatePublicCaptureBundle(quarter, "decision-attempt", attempt);
  assert.equal(firstProof.baselineSha256, sha256(encode({})));
  const destination = join(directory, "restored");
  const first = installPublicCaptureBundle(quarter, destination, { bytes: attempt, sha256: sha256(attempt) }, "decision-attempt");
  assert.deepEqual(first, capturePublicSnapshotManifest(source));
  assert.deepEqual(readFileSync(join(destination, "decision-backup", "catalog-intake.json")),
    readFileSync(join(source, "decision-backup", "catalog-intake.json")));

  now = Date.parse("2026-12-31T21:30:00.000Z");
  const decision = { date: "2026-12-31", closeAt: decisionAt };
  const entry = { date: "2027-01-04", closeAt: "2027-01-04T21:00:00.000Z" };
  const frozenAt = new Date(now).toISOString();
  const registration = readFileSync("research/valuation/prospective-public-shadow-registration-2026q4.json");
  const securityId = "ISIN:US0000000001";
  const forecast = encode({ rows: [{ securityId, ticker: "FIX" }],
    freeze: { frozenAt, entry, shadowRegistrationSha256: sha256(registration) } });
  const forecastDirectory = join(source, "decision/steps/forecast");
  write(join(forecastDirectory, "decision-forecast-ledger.json"), forecast);
  json(join(forecastDirectory, "decision-forecast-intake.json"), { decision, frozenAt, forecastLedgerSha256: sha256(forecast) });
  const frozen = legacy(packPublicCaptureBundle(quarter, source, "decision", first));
  assert.equal(validatePublicCaptureBundle(quarter, "decision", frozen).baselineSha256, firstProof.manifestSha256);
  const envelope = JSON.parse(gunzipSync(frozen).toString("utf8"));
  assert.equal(Object.keys(envelope.blobs).length, 2);
  const second = installPublicCaptureBundle(quarter, destination, { bytes: frozen, sha256: sha256(frozen) }, "decision");
  assert.deepEqual(second, capturePublicSnapshotManifest(source));

  now = Date.parse("2027-01-04T21:30:00.000Z");
  const pending = join(source, "entry/price-attempts/attempt-first/nasdaq-close-official-2027-01-04/FIX.json");
  write(pending, "partial raw reply");
  write(pending.replace(".json", ".observed"), "2027-01-04T21:01:00.000Z");
  write(join(dirname(pending), "orphan.observed"), "unfinished");
  write(join(dirname(pending), "orphan.retained"), "unfinished");
  write(join(dirname(pending), "another.conflict"), "");
  const partial = legacy(packPublicCaptureBundle(quarter, source, "entry", second));
  const partialManifest = installPublicCaptureBundle(quarter, destination, { bytes: partial, sha256: sha256(partial) }, "entry");
  assert.equal(readFileSync(join(destination, "entry/price-attempts/attempt-first/nasdaq-close-official-2027-01-04/FIX.json"), "utf8"),
    "partial raw reply");
  assert.ok(Object.hasOwn(partialManifest, "entry/price-attempts/attempt-first/nasdaq-close-official-2027-01-04/FIX.observed"));
  assert.ok(Object.hasOwn(partialManifest, "entry/price-attempts/attempt-first/nasdaq-close-official-2027-01-04/another.conflict"));
  assert.equal(Object.keys(partialManifest).some((name) => name.includes("/orphan.")), false);

  const entryDirectory = join(source, "entry/price-attempts/attempt-first/steps/entries");
  const portfolios = { sample: { intended: [{ securityId, weight: 1 }] } };
  const entries = [{ securityId, ticker: "FIX", status: "unresolved", entryDate: entry.date, price: null, quoteDate: null }];
  const entryLedger = encode({ decision, entry, decisionLedgerSha256: sha256(forecast), portfolios, entries });
  write(join(entryDirectory, "entry-ledger.json"), entryLedger);
  const quoteDirectory = join(source, "entry/price-attempts/attempt-first/steps/checked");
  const quoteLedger = encode([]);
  write(join(quoteDirectory, "quote-crosscheck-official-ledger.json"), quoteLedger);
  const quoteReceipt = encode({ decision: entry, ledgerSha256: sha256(quoteLedger), shaBySource: {} });
  write(join(quoteDirectory, "quote-crosscheck-official-intake.json"), quoteReceipt);
  json(join(entryDirectory, "entry-intake.json"), { mode: "registered-public-shadow-entry", decision,
    decisionLedgerSha256: sha256(forecast), entryLedgerSha256: sha256(entryLedger), entryStates: {},
    forecastReceiptSha256: sha256(readFileSync(join(forecastDirectory, "decision-forecast-intake.json"))),
    entryReceiptSha256: sha256(quoteReceipt), sourceQuoteLedgerSha256: sha256(quoteLedger) });
  const entryBundle = legacy(packPublicCaptureBundle(quarter, source, "entry", partialManifest));
  const third = installPublicCaptureBundle(quarter, destination, { bytes: entryBundle, sha256: sha256(entryBundle) }, "entry");
  assert.deepEqual(third, capturePublicSnapshotManifest(source));

  const records = [attempt, frozen, partial, entryBundle].map((bytes, sequence, all) => ({
    sequence, bytes, sha256: sha256(bytes), parentSha256: sequence ? sha256(all[sequence - 1]) : null,
    kind: sequence === 0 ? "decision-attempt" as const : sequence === 1 ? "decision" as const : "entry" as const,
  }));
  const dependencies = {
    head: async () => records.at(-1)!,
    record: async (_quarter: string, hash: string) => records.find((record) => record.sha256 === hash) ?? null,
    preparation: async () => null,
  };
  // The trusted calendar advances, while all original capture envelopes keep their old hash.
  const calendarPath = "research/valuation/prospective-calendar.json";
  const originalCalendar = readFileSync(calendarPath);
  const extension = JSON.parse(originalCalendar.toString("utf8"));
  extension.through = "2029-12-31";
  write(calendarPath, encode(extension));
  assert.throws(() => validatePublicCaptureBundle(quarter, "decision-attempt", attempt), /not retained/);
  assert.throws(() => validatePublicCaptureBundle(quarter, "decision-attempt", packedAttempt), /not retained/);
  write(`research/valuation/calendar-custody/${sha256(originalCalendar)}.json`, originalCalendar);
  const changedCalendar = { ...extension, closed: [...extension.closed, "2027-01-04"] };
  write(calendarPath, encode(changedCalendar));
  await assert.rejects(restoreHostedPublicHoldingInput(join(directory, "changed-calendar"), quarter, dependencies));
  write(calendarPath, encode(extension));
  const futureCapture = packPublicCaptureBundle(quarter, source, "decision-attempt");
  write(calendarPath, encode({ ...extension, through: "2030-12-31" }));
  installPublicCaptureBundle(quarter, join(directory, "embedded-calendar"),
    { bytes: futureCapture, sha256: sha256(futureCapture) }, "decision-attempt");
  const holdingRoot = join(directory, "hosted-worker");
  const restoredHolding = await restoreHostedPublicHoldingInput(holdingRoot, quarter, dependencies);
  assert.equal(restoredHolding.status, "restored");
  assert.deepEqual(capturePublicSnapshotManifest(join(holdingRoot, "prospective-public-live-2026q4")), third);
  await assert.rejects(restoreHostedPublicHoldingInput(holdingRoot, quarter, dependencies), /fresh hosted/);
  const incomplete = join(directory, "incomplete-hosted-worker");
  assert.equal((await restoreHostedPublicHoldingInput(incomplete, quarter, { ...dependencies, head: async () => records[2] })).status,
    "awaiting-entry-evidence");
  const decisionOnly = await restoreHostedPublicDecisionInput(join(directory, "decision-only"), quarter,
    { ...dependencies, head: async () => records[1] });
  assert.equal(decisionOnly.status, "restored");
  assert.deepEqual(capturePublicSnapshotManifest(decisionOnly.path), second);
  assert.equal((await restoreHostedPublicDecisionInput(join(directory, "draft-only"), quarter,
    { ...dependencies, head: async () => records[0] })).status, "awaiting-decision-evidence");
  assert.equal(existsSync(join(incomplete, "prospective-public-live-2026q4")), false);
  await assert.rejects(restoreHostedPublicHoldingInput(join(directory, "missing-link"), quarter,
    { ...dependencies, record: async () => null }), /chain is incomplete/);

  const absent = join(directory, "absent");
  assert.throws(() => installPublicCaptureBundle(quarter, absent, { bytes: frozen, sha256: sha256(frozen) }, "decision"),
    /Missing prior capture member/);
  const badHash = join(directory, "bad-hash");
  assert.throws(() => installPublicCaptureBundle(quarter, badHash, { bytes: attempt, sha256: "0".repeat(64) }, "decision-attempt"),
    /checksum mismatch/);
  assert.equal(existsSync(badHash), false);
  assert.throws(() => validatePublicCaptureBundle("2027q1", "entry", entryBundle), /registered four-fund cohort/);
  assert.throws(() => validatePublicCaptureBundle(quarter, "entry", frozen));

  const tampered = JSON.parse(gunzipSync(frozen).toString("utf8"));
  tampered.registrationSha256 = "0".repeat(64);
  const wrongRegistration = gzipSync(Buffer.from(encode(tampered)));
  assert.throws(() => validatePublicCaptureBundle(quarter, "decision", wrongRegistration));

  const changed = JSON.parse(gunzipSync(frozen).toString("utf8"));
  const forecastName = "decision/steps/forecast/decision-forecast-ledger.json";
  const invalidForecast = Buffer.from("altered forecast");
  delete changed.blobs[changed.manifest[forecastName]];
  changed.manifest[forecastName] = sha256(invalidForecast);
  changed.blobs[sha256(invalidForecast)] = invalidForecast.toString("base64");
  const wrongLedger = gzipSync(Buffer.from(encode(changed)));
  const invalidDestination = join(directory, "invalid-ledger");
  installPublicCaptureBundle(quarter, invalidDestination, { bytes: attempt, sha256: sha256(attempt) }, "decision-attempt");
  assert.throws(() => installPublicCaptureBundle(quarter, invalidDestination,
    { bytes: wrongLedger, sha256: sha256(wrongLedger) }, "decision"), /does not match its ledger/);
  assert.equal(existsSync(join(invalidDestination, forecastName)), false);

  const external = join(directory, "outside");
  write(external, "outside archive");
  symlinkSync(external, join(source, "entry", "escape"));
  assert.throws(() => capturePublicSnapshotManifest(source), /symlink escapes/);
});

test("quarterly captures require independently trusted registration and all registered fund sources", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "amber-quarterly-capture-test-"));
  const previous = process.cwd();
  t.after(() => { process.chdir(previous); rmSync(directory, { recursive: true, force: true }); });
  let now = Date.parse("2027-03-31T20:10:00.000Z");
  t.mock.method(Date, "now", () => now);
  const source = fixture(directory, observedAt);
  cpSync(join(repo, "research/valuation/prospective-public-neutral-registration-2026q4.json"),
    join(directory, "research/valuation/prospective-public-neutral-registration-2026q4.json"));
  process.chdir(directory);

  const preparation = join(source, "decision-backup");
  rmSync(preparation, { recursive: true });
  const quarterly = "2027q1";
  const decision = { date: "2027-03-31", closeAt: "2027-03-31T20:00:00.000Z" };
  const entry = { date: "2027-04-01", closeAt: "2027-04-01T20:00:00.000Z" };
  const capturedAt = "2027-03-31T15:00:00.000Z";
  const registeredAt = "2027-03-30T15:00:00.000Z";
  const funds = ["IJR", "SPSM", "IJH", "MDY", "SPY", "IVV"];
  const sourceNames = [...funds.map((fund) => `${fund.toLowerCase()}-filing.xml`), "largecap-workbook.xlsx"];
  const fundSources = Object.fromEntries(sourceNames.map((name) => [name, {
    sha256: write(join(preparation, "fund-sources", name), `file ${name}`),
  }]));
  const fundReceipt = { schemaVersion: 1, mode: "collect", quarter: quarterly, reportDate: "2026-12-31",
    decisionClose: decision.closeAt, observedAt: "2027-03-29T15:00:00.000Z",
    funds: funds.map((ticker) => ({ ticker })), largeCap: { status: "included" }, sources: fundSources };
  const fundReceiptBytes = JSON.stringify(fundReceipt, null, 2) + "\n";
  write(join(preparation, "fund-sources", "receipt.json"), fundReceiptBytes);
  const primary = JSON.parse(readFileSync("research/valuation/prospective-public-shadow-registration-2026q4.json", "utf8"));
  Object.assign(primary, { quarter: quarterly, registeredAt, decisionClose: decision.closeAt, entryClose: entry.closeAt,
    fundRosterReceiptSha256: sha256(fundReceiptBytes),
    scope: "Quarterly expanded public-source operating-company shadow comparison for Amber valuation research.",
    universe: [
      "2026-12-31 IJH and MDY common classes corroborated by exact identifiers.",
      "2026-12-31 IJR and SPSM common classes corroborated by exact identifiers.",
      "2026-12-31 SPY and IVV common classes corroborated by exact identifiers and original USD marks.",
      "Use original listed filing share counts and the base plan's dollar capitalization thresholds.",
    ],
  });
  const neutral = JSON.parse(readFileSync("research/valuation/prospective-public-neutral-registration-2026q4.json", "utf8"));
  Object.assign(neutral, { registeredAt, baseShadowRegistrationSha256: sha256(encode(primary)) });
  const registration = Buffer.from(encode({ schemaVersion: 1, primary, neutral, fundReceipt }));
  write(join(source, "quarter-registration.json"), registration);

  const files = ["sec-company-tickers-exchange.json", "2026q4-master.gz", "2027q1-master.gz"];
  const sources = Object.fromEntries(files.map((name) => [name, {
    source: `https://example.test/${name}`, sha256: write(join(preparation, name), `fixture ${name}`),
  }]));
  const deliverySha = json(join(preparation, "identity-source-capture.json"), { observedAt: capturedAt, sources });
  const ledgerSha = json(join(preparation, "equity-ledger.json"), []);
  const identitySha = json(join(preparation, "identity-intake.json"), {
    observedAt: capturedAt, decisionClose: decision.closeAt, sourceDeliverySha256: deliverySha,
    ledgerSha256: ledgerSha, fundSourceReceiptSha256: sha256(fundReceiptBytes),
  });
  const cik = "0000000123";
  const catalogName = `CIK${cik}.json`;
  const raw = Buffer.from('{"cik":"123"}');
  const pin = { source: `https://data.sec.gov/submissions/${catalogName}`, observedAt: capturedAt, sha256: sha256(raw) };
  json(join(preparation, "issuer-catalogs", `${catalogName}.pin`), pin);
  write(join(preparation, "issuer-catalogs", `${catalogName}.gz`), gzipSync(raw));
  const catalogSha = json(join(preparation, "cat-ledger.json"), [{ cik, catalog: pin }]);
  json(join(preparation, "catalog-intake.json"), {
    intakeSha256: identitySha, inputLedgerSha256: ledgerSha, outputLedgerSha256: catalogSha, archivedCatalogs: 1,
  });
  const trust = { calendarBytes: readFileSync("research/valuation/prospective-calendar.json"), quarterRegistrationBytes: registration };
  assert.throws(() => packPublicCaptureBundle(quarterly, source, "decision-attempt"), /registered four-fund cohort/);
  const attempt = packPublicCaptureBundle(quarterly, source, "decision-attempt", {}, trust);
  const attemptProof = validatePublicCaptureBundle(quarterly, "decision-attempt", attempt, trust);
  const restored = join(directory, "restored-quarter");
  const first = installPublicCaptureBundle(quarterly, restored, { bytes: attempt, sha256: sha256(attempt) }, "decision-attempt", trust);
  assert.equal(first["quarter-registration.json"], sha256(registration));
  assert.equal(first["decision-backup/fund-sources/largecap-workbook.xlsx"], fundSources["largecap-workbook.xlsx"].sha256);

  const missingRegistration = JSON.parse(gunzipSync(attempt).toString("utf8"));
  delete missingRegistration.blobs[missingRegistration.manifest["quarter-registration.json"]];
  delete missingRegistration.manifest["quarter-registration.json"];
  assert.throws(() => validatePublicCaptureBundle(quarterly, "decision-attempt",
    gzipSync(Buffer.from(encode(missingRegistration))), trust), /independently verified quarterly registration/);
  const workbook = join(preparation, "fund-sources", "largecap-workbook.xlsx");
  write(workbook, "changed");
  assert.throws(() => packPublicCaptureBundle(quarterly, source, "decision-attempt", {}, trust), /fund source is missing or changed/);
  write(workbook, "file largecap-workbook.xlsx");

  const omitted = JSON.parse(gunzipSync(attempt).toString("utf8"));
  const omittedName = "decision-backup/fund-sources/largecap-workbook.xlsx";
  delete omitted.blobs[omitted.manifest[omittedName]];
  delete omitted.manifest[omittedName];
  assert.throws(() => validatePublicCaptureBundle(quarterly, "decision-attempt", gzipSync(Buffer.from(encode(omitted))), trust),
    /fund source is missing or changed/);
  const substituted = JSON.parse(gunzipSync(attempt).toString("utf8"));
  delete substituted.blobs[substituted.manifest[omittedName]];
  substituted.manifest[omittedName] = sha256("altered workbook");
  substituted.blobs[sha256("altered workbook")] = Buffer.from("altered workbook").toString("base64");
  assert.throws(() => validatePublicCaptureBundle(quarterly, "decision-attempt", gzipSync(Buffer.from(encode(substituted))), trust),
    /fund source is missing or changed/);
  assert.throws(() => validatePublicCaptureBundle(quarterly, "decision-attempt", attempt,
    { ...trust, calendarBytes: Buffer.concat([trust.calendarBytes, Buffer.from(" ")]) }));
  assert.throws(() => validatePublicCaptureBundle("2027q2", "decision-attempt", attempt, trust), /registered quarterly cohort/);
  const otherReceipt = structuredClone(fundReceipt);
  otherReceipt.sources["largecap-workbook.xlsx"].sha256 = sha256("a different registered workbook");
  const otherPrimary = { ...primary, fundRosterReceiptSha256: sha256(JSON.stringify(otherReceipt, null, 2) + "\n") };
  const otherNeutral = { ...neutral, baseShadowRegistrationSha256: sha256(encode(otherPrimary)) };
  const otherRegistration = Buffer.from(encode({ schemaVersion: 1, primary: otherPrimary, neutral: otherNeutral, fundReceipt: otherReceipt }));
  assert.throws(() => validatePublicCaptureBundle(quarterly, "decision-attempt", attempt,
    { ...trust, quarterRegistrationBytes: otherRegistration }));

  now = Date.parse("2027-03-31T20:30:00.000Z");
  const frozenAt = new Date(now).toISOString();
  const securityId = "ISIN:US0000000001";
  const forecast = encode({ rows: [{ securityId, ticker: "FIX" }],
    freeze: { frozenAt, entry, shadowRegistrationSha256: sha256(encode(primary)) } });
  const forecastDirectory = join(source, "decision/steps/forecast");
  write(join(forecastDirectory, "decision-forecast-ledger.json"), forecast);
  json(join(forecastDirectory, "decision-forecast-intake.json"), { decision, frozenAt, forecastLedgerSha256: sha256(forecast) });
  const frozen = packPublicCaptureBundle(quarterly, source, "decision", first, trust);
  assert.equal(validatePublicCaptureBundle(quarterly, "decision", frozen, trust).baselineSha256, attemptProof.manifestSha256);
  const second = installPublicCaptureBundle(quarterly, restored, { bytes: frozen, sha256: sha256(frozen) }, "decision", trust);
  now = Date.parse("2027-04-01T20:30:00.000Z");
  write(join(source, "entry/price-attempts/attempt-first/raw.json"), "partial reply");
  const partial = packPublicCaptureBundle(quarterly, source, "entry", second, trust);
  const third = installPublicCaptureBundle(quarterly, restored, { bytes: partial, sha256: sha256(partial) }, "entry", trust);
  assert.equal(readFileSync(join(restored, "entry/price-attempts/attempt-first/raw.json"), "utf8"), "partial reply");
  const quoteDirectory = join(source, "entry/price-attempts/attempt-first/steps/checked");
  const quoteLedger = encode([]);
  write(join(quoteDirectory, "quote-crosscheck-official-ledger.json"), quoteLedger);
  const quoteReceipt = encode({ decision: entry, ledgerSha256: sha256(quoteLedger), shaBySource: {} });
  write(join(quoteDirectory, "quote-crosscheck-official-intake.json"), quoteReceipt);
  const entriesDirectory = join(source, "entry/price-attempts/attempt-first/steps/entries");
  const portfolios = { sample: { intended: [{ securityId, weight: 1 }] } };
  const entries = [{ securityId, ticker: "FIX", status: "unresolved", entryDate: entry.date, price: null, quoteDate: null }];
  const entryLedger = encode({ decision, entry, decisionLedgerSha256: sha256(forecast), portfolios, entries });
  write(join(entriesDirectory, "entry-ledger.json"), entryLedger);
  json(join(entriesDirectory, "entry-intake.json"), { mode: "registered-public-shadow-entry", decision,
    decisionLedgerSha256: sha256(forecast), entryLedgerSha256: sha256(entryLedger), entryStates: {},
    forecastReceiptSha256: sha256(readFileSync(join(forecastDirectory, "decision-forecast-intake.json"))),
    entryReceiptSha256: sha256(quoteReceipt), sourceQuoteLedgerSha256: sha256(quoteLedger) });
  const completed = packPublicCaptureBundle(quarterly, source, "entry", third, trust);
  const finalManifest = installPublicCaptureBundle(quarterly, restored, { bytes: completed, sha256: sha256(completed) }, "entry", trust);
  assert.deepEqual(finalManifest, capturePublicSnapshotManifest(source));
});
