import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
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

test("capture deltas restore the frozen cohort and preserve verified prior evidence", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "amber-public-capture-test-"));
  const previous = process.cwd();
  t.after(() => { process.chdir(previous); rmSync(directory, { recursive: true, force: true }); });
  let now = Date.parse("2026-12-31T21:10:00.000Z");
  t.mock.method(Date, "now", () => now);
  const source = fixture(directory, observedAt);
  process.chdir(directory);

  const attempt = packPublicCaptureBundle(quarter, source, "decision-attempt");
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
  const frozen = packPublicCaptureBundle(quarter, source, "decision", first);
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
  const partial = packPublicCaptureBundle(quarter, source, "entry", second);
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
  const entryBundle = packPublicCaptureBundle(quarter, source, "entry", partialManifest);
  const third = installPublicCaptureBundle(quarter, destination, { bytes: entryBundle, sha256: sha256(entryBundle) }, "entry");
  assert.deepEqual(third, capturePublicSnapshotManifest(source));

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
