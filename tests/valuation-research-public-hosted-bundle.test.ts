import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import {
  installHostedPublicPreparation, packHostedPublicPreparation, validateHostedPublicPreparation,
} from "../scripts/valuation-research-public-hosted-bundle.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { selectPublicPreparation } from "../scripts/valuation-research-public-shadow-preparation.ts";
import { hostedPublicPreparationDigest, loadHostedPublicPreparation, saveHostedPublicPreparation,
  verifyHostedPublicPreparationAccess } from "../scripts/valuation-research-public-preparation-store.ts";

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

test("hosted preparation validates the trusted cohort and preserves local preparation", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "amber-hosted-bundle-test-"));
  const previous = process.cwd();
  t.after(() => {
    process.chdir(previous);
    rmSync(directory, { recursive: true, force: true });
  });
  t.mock.method(Date, "now", () => Date.parse("2026-12-31T16:00:00.000Z"));
  const source = fixture(directory, observedAt);
  process.chdir(directory);

  const packed = packHostedPublicPreparation(quarter, source);
  const stored = { bytes: packed, sha256: sha256(packed) };
  validateHostedPublicPreparation(quarter, packed);

  const restored = join(directory, "restored");
  assert.equal(installHostedPublicPreparation(quarter, restored, stored), true);
  assert.deepEqual(readFileSync(join(restored, "decision-backup", "catalog-intake.json")),
    readFileSync(join(source, "decision-backup", "catalog-intake.json")));
  assert.equal(installHostedPublicPreparation(quarter, restored, stored), false);

  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const close = calendar.session("2026-12-31");
  const afterClose = Date.parse("2026-12-31T21:01:00.000Z");
  assert.equal(selectPublicPreparation(restored, close, afterClose)?.selection.basis, "early-backup");
  cpSync(join(source, "decision-backup"), join(restored, "decision"), { recursive: true });
  assert.equal(selectPublicPreparation(restored, close, afterClose)?.selection.basis, "regular");
  assert.equal(installHostedPublicPreparation(quarter, restored, stored), false);

  const partial = join(directory, "partial");
  write(join(partial, "decision-backup", "in-progress"), "preserve this local evidence");
  assert.equal(installHostedPublicPreparation(quarter, partial, stored), true);
  const [saved] = readdirSync(partial).filter((name) => name.startsWith(".incomplete-local-preparation-"));
  assert.ok(saved);
  assert.equal(readFileSync(join(partial, saved, "decision-backup", "in-progress"), "utf8"), "preserve this local evidence");

  const corrupt = join(directory, "corrupt");
  assert.throws(() => installHostedPublicPreparation(quarter, corrupt, { ...stored, sha256: "0".repeat(64) }), /checksum mismatch/);
  assert.equal(existsSync(corrupt), false);

  const changedMember = JSON.parse(gunzipSync(packed).toString("utf8"));
  changedMember.members["decision-backup/equity-ledger.json"].data = Buffer.from("altered ledger").toString("base64");
  const repacked = gzipSync(Buffer.from(encode(changedMember)));
  const corruptedMember = join(directory, "corrupted-member");
  assert.throws(() => installHostedPublicPreparation(quarter, corruptedMember, { bytes: repacked, sha256: sha256(repacked) }));
  assert.equal(existsSync(join(corruptedMember, "decision-backup")), false);

  const contents = JSON.parse(gunzipSync(packed).toString("utf8"));
  contents.registrationSha256 = "0".repeat(64);
  const wrongRegistration = gzipSync(Buffer.from(encode(contents)));
  const untrusted = join(directory, "untrusted");
  assert.throws(() => installHostedPublicPreparation(quarter, untrusted,
    { bytes: wrongRegistration, sha256: sha256(wrongRegistration) }));
  assert.equal(existsSync(join(untrusted, "decision-backup")), false);

  contents.registrationSha256 = JSON.parse(gunzipSync(packed).toString("utf8")).registrationSha256;
  contents.kind = "preparation-rehearsal";
  const rehearsal = gzipSync(Buffer.from(encode(contents)));
  assert.throws(() => validateHostedPublicPreparation(quarter, rehearsal), /preparation-rehearsal/);
  assert.throws(() => validateHostedPublicPreparation("2027q1", packed), /registered four-fund cohort/);

  const offSession = join(directory, "off-session-fixture");
  fixture(offSession, "2026-12-30T15:00:00.000Z");
  assert.throws(() => packHostedPublicPreparation(quarter, join(offSession, "source")), /same-session preparation/);
});

test("private Postgres accepts one immutable hosted preparation and restores it on a fresh connection", {
  skip: !process.env.AMBER_TEST_POSTGRES_URL && "Set AMBER_TEST_POSTGRES_URL to a local Postgres server",
}, async (t) => {
  const database = new URL(process.env.AMBER_TEST_POSTGRES_URL!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname), "Use a local test database.");
  const server = new Client({ connectionString: database.href });
  await server.connect();
  t.after(() => server.end());
  const name = `amber_hosted_prep_${randomUUID().replaceAll("-", "")}`;
  await server.query(`create database ${name}`);
  database.pathname = "/" + name;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  t.after(async () => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    const cleanup = new Client({ connectionString: process.env.AMBER_TEST_POSTGRES_URL });
    await cleanup.connect();
    try {
      await cleanup.query(`drop database ${name}`);
    } finally {
      await cleanup.end();
    }
  });
  process.env.DATABASE_URL = database.href;

  const client = new Client({ connectionString: database.href });
  await client.connect();
  try {
    const migration = readFileSync(join(repo, "drizzle/0026_valuation_research_hosted_preparations.sql"), "utf8");
    await client.query(migration);
    await client.query(migration);
  } finally {
    await client.end();
  }

  const directory = mkdtempSync(join(tmpdir(), "amber-hosted-store-test-"));
  const previous = process.cwd();
  t.after(() => {
    process.chdir(previous);
    rmSync(directory, { recursive: true, force: true });
  });
  t.mock.method(Date, "now", () => Date.parse("2026-12-31T16:00:00.000Z"));
  const source = fixture(directory, observedAt);
  const competing = fixture(join(directory, "earlier"), "2026-12-31T14:59:00.000Z");
  process.chdir(directory);

  await verifyHostedPublicPreparationAccess();
  assert.equal(await loadHostedPublicPreparation(quarter), null);
  const options = [source, competing].map((archive) => packHostedPublicPreparation(quarter, archive));
  const concurrent = await Promise.allSettled(options.map((bytes) => saveHostedPublicPreparation(quarter, bytes)));
  const winners = concurrent.filter((result) => result.status === "fulfilled");
  assert.equal(winners.length, 1);
  assert.equal(winners[0].value.status, "stored");
  assert.match(String(concurrent.find((result) => result.status === "rejected")?.reason), /immutable archive/);
  const archived = await loadHostedPublicPreparation(quarter);
  assert.ok(archived);
  assert.equal(archived.sha256, winners[0].value.sha256);
  assert.equal(await hostedPublicPreparationDigest(quarter), archived.sha256);
  assert.equal((await saveHostedPublicPreparation(quarter, archived.bytes)).status, "already-stored");
  assert.equal(installHostedPublicPreparation(quarter, join(directory, "restored"), archived), true);
});
