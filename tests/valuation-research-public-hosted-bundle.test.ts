import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
import { assembleProspectiveFundSources } from "../scripts/valuation-research-prospective-fund-sources.ts";
import { selectPublicPreparation } from "../scripts/valuation-research-public-shadow-preparation.ts";
import { registerPublicShadowQuarter } from "../scripts/valuation-research-public-shadow-registration.ts";
import { hostedPublicPreparationDigest, loadHostedPublicPreparation, loadSelectedHostedPublicPreparation, selectHostedPublicPreparation, saveHostedPublicPreparation,
  verifyHostedPublicPreparationAccess } from "../scripts/valuation-research-public-preparation-store.ts";
import { capturePublicSnapshotManifest, packPublicCaptureBundle } from "../scripts/valuation-research-public-capture-bundle.ts";
import { publicCaptureHead, savePublicCaptureRecord } from "../scripts/valuation-research-public-capture-store.ts";
import { runPublicHostedCapture } from "../scripts/valuation-research-public-hosted-capture.ts";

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

function sponsorWorkbook() {
  const python = `
import io, sys, zipfile
strings = ["Ticker Symbol:", "SPY", "Holdings:", "As of 31-Mar-2027", "Ticker", "Identifier", "Local Currency", "AAA", "037833100", "USD"]
shared = '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' + ''.join('<si><t>' + s + '</t></si>' for s in strings) + '</sst>'
workbook = '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="holdings" sheetId="1" r:id="rId1"/></sheets></workbook>'
rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
rows = {2: [('A2', 0), ('B2', 1)], 3: [('A3', 2), ('B3', 3)], 5: [('B5', 4), ('C5', 5), ('H5', 6)], 6: [('B6', 7), ('C6', 8), ('H6', 9)]}
sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + ''.join('<row r="' + str(n) + '">' + ''.join('<c r="' + cell + '" t="s"><v>' + str(value) + '</v></c>' for cell, value in cells) + '</row>' for n, cells in rows.items()) + '</sheetData></worksheet>'
output = io.BytesIO()
with zipfile.ZipFile(output, 'w') as archive:
    for name, value in [('xl/workbook.xml', workbook), ('xl/_rels/workbook.xml.rels', rels), ('xl/sharedStrings.xml', shared), ('xl/worksheets/sheet1.xml', sheet)]:
        archive.writestr(name, value)
sys.stdout.buffer.write(output.getvalue())
`;
  return execFileSync(process.env.AMBER_SHADOW_PYTHON ?? "python3", ["-c", python]);
}

async function recurringFixture(root: string, includeLargeCaps: boolean, observed = "2027-03-31T15:00:00.000Z") {
  const archive = fixture(root, observed);
  const research = join(root, "research/valuation");
  for (const name of ["prospective-public-neutral-registration-2026q4.json",
    "prospective-public-largecap-expansion-registration.json"]) {
    cpSync(join(repo, "research/valuation", name), join(research, name));
  }
  mkdirSync(join(root, "scripts"), { recursive: true });
  cpSync(join(repo, "scripts/valuation-research-spy-crosswalk.py"), join(root, "scripts/valuation-research-spy-crosswalk.py"));
  process.chdir(root);
  const identities: Record<string, { cik: string; series: string | null }> = {
    ijr: { cik: "1100663", series: "S000004313" },
    spsm: { cik: "1064642", series: "S000041317" },
    ijh: { cik: "1100663", series: "S000004307" },
    mdy: { cik: "936958", series: null },
    spy: { cik: "884394", series: null },
    ivv: { cik: "1100663", series: "S000004310" },
  };
  const accession = "0001234567-27-000001";
  const files = new Map<string, Buffer>();
  const workbook = sponsorWorkbook();
  const read = async (name: string) => {
    if (name === "spy-sponsor-holdings.xlsx") {
      files.set(name, workbook);
      return workbook;
    }
    const fund = identities[name.split("-")[0]];
    assert.ok(fund);
    const directory = `/Archives/edgar/data/${fund.cik}/${accession.replaceAll("-", "")}/`;
    const content = name.endsWith(".atom")
      ? `<feed><entry><updated>2027-03-25T12:00:00-04:00</updated><content><filing-type>NPORT-P</filing-type><accession-number>${accession}</accession-number><filing-href>https://www.sec.gov${directory}${accession}-index.htm</filing-href></content></entry></feed>`
      : name.endsWith(".html")
        ? `>Accepted</div><div class="info">2027-03-25 12:00:00</div>>Period of Report</div><div class="info">2026-12-31</div><a href="${directory}primary_doc.xml">XML</a>`
        : `<formData><regCik>${fund.cik.padStart(10, "0")}</regCik><seriesId>${fund.series ?? ""}</seriesId><repPdDate>2026-12-31</repPdDate><invstOrSec><name>Listed issuer</name><cusip>037833100</cusip><assetCat>EC</assetCat><payoffProfile>Long</payoffProfile><valUSD>100</valUSD><pctVal>100</pctVal><balance>1</balance><units>NS</units><curCd>USD</curCd><fairValLevel>1</fairValLevel></invstOrSec></formData>`;
    const bytes = Buffer.from(content);
    files.set(name, bytes);
    return bytes;
  };
  const expansion = sha256(readFileSync(join(research, "prospective-public-largecap-expansion-registration.json")));
  const unavailable = { status: "unavailable" as const, registrationSha256: expansion, reason: "Fixture has four funds." };
  const { receipt } = await assembleProspectiveFundSources("collect", "2027q1", "2027-03-31T14:30:00.000Z",
    read, undefined, includeLargeCaps ? undefined : unavailable);
  const funds = join(root, "fund-sources");
  mkdirSync(funds, { recursive: true });
  for (const [name, bytes] of files) write(join(funds, name), bytes);
  const fundReceipt = JSON.stringify({ ...receipt, observedAt: "2027-03-31T14:40:00.000Z" }, null, 2) + "\n";
  write(join(funds, "receipt.json"), fundReceipt);
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync(join(research, "prospective-calendar.json"), "utf8")));
  await registerPublicShadowQuarter(archive, funds, calendar);
  cpSync(funds, join(archive, "decision-backup", "fund-sources"), { recursive: true });

  const preparation = join(archive, "decision-backup");
  const identityPath = join(preparation, "identity-intake.json");
  const identity = JSON.parse(readFileSync(identityPath, "utf8"));
  identity.decisionClose = "2027-03-31T20:00:00.000Z";
  identity.fundSourceReceiptSha256 = sha256(fundReceipt);
  const identitySha = json(identityPath, identity);
  const catalogPath = join(preparation, "catalog-intake.json");
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  catalog.intakeSha256 = identitySha;
  json(catalogPath, catalog);
  return archive;
}

test("recurring hosted preparation restores its verified registration and fund sources", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "amber-recurring-hosted-test-"));
  const previous = process.cwd();
  t.after(() => { process.chdir(previous); rmSync(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-03-31T15:30:00.000Z") });
  for (const includeLargeCaps of [false, true]) {
    const root = join(directory, includeLargeCaps ? "six-funds" : "four-funds");
    const archive = await recurringFixture(root, includeLargeCaps);
    const packed = packHostedPublicPreparation("2027q1", archive);
    const stored = { bytes: packed, sha256: sha256(packed) };
    validateHostedPublicPreparation("2027q1", packed);
    const restored = join(root, "restored");
    assert.equal(installHostedPublicPreparation("2027q1", restored, stored), true);
    assert.deepEqual(readFileSync(join(restored, "quarter-registration.json")),
      readFileSync(join(archive, "quarter-registration.json")));
    assert.deepEqual(readFileSync(join(restored, "decision-backup/fund-sources/receipt.json")),
      readFileSync(join(archive, "decision-backup/fund-sources/receipt.json")));
    if (includeLargeCaps) {
      assert.deepEqual(readFileSync(join(restored, "decision-backup/fund-sources/spy-sponsor-holdings.xlsx")),
        readFileSync(join(archive, "decision-backup/fund-sources/spy-sponsor-holdings.xlsx")));
    }
    const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
    assert.equal(selectPublicPreparation(restored, calendar.session("2027-03-31"),
      Date.parse("2027-03-31T20:01:00.000Z"))?.selection.basis, "early-backup");

    const registered = join(root, "registered");
    write(join(registered, "quarter-registration.json"), readFileSync(join(archive, "quarter-registration.json")));
    assert.equal(installHostedPublicPreparation("2027q1", registered, stored), true);
    assert.deepEqual(readFileSync(join(registered, "quarter-registration.json")),
      readFileSync(join(archive, "quarter-registration.json")));

    const conflict = join(root, "conflict");
    write(join(conflict, "quarter-registration.json"), "other registration");
    assert.throws(() => installHostedPublicPreparation("2027q1", conflict, stored), /conflicts with the local quarterly registration/);
    assert.equal(readFileSync(join(conflict, "quarter-registration.json"), "utf8"), "other registration");
    assert.equal(existsSync(join(conflict, "decision-backup")), false);

    const tampered = JSON.parse(gunzipSync(packed).toString("utf8"));
    tampered.members["quarter-registration.json"].data = Buffer.from("different registration").toString("base64");
    assert.throws(() => validateHostedPublicPreparation("2027q1", gzipSync(Buffer.from(encode(tampered)))));
    assert.throws(() => validateHostedPublicPreparation("2027q2", packed));

    if (includeLargeCaps) {
      const preparation = join(archive, "decision-backup");
      const fundDirectory = join(preparation, "fund-sources");
      const replacement = Buffer.from("not a sponsor workbook");
      write(join(fundDirectory, "spy-sponsor-holdings.xlsx"), replacement);
      const receiptPath = join(fundDirectory, "receipt.json");
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
      receipt.sources["spy-sponsor-holdings.xlsx"].sha256 = sha256(replacement);
      const receiptBytes = JSON.stringify(receipt, null, 2) + "\n";
      write(receiptPath, receiptBytes);
      const registrationPath = join(archive, "quarter-registration.json");
      const quarterly = JSON.parse(readFileSync(registrationPath, "utf8"));
      quarterly.fundReceipt = receipt;
      quarterly.primary.fundRosterReceiptSha256 = sha256(receiptBytes);
      quarterly.neutral.baseShadowRegistrationSha256 = sha256(encode(quarterly.primary));
      json(registrationPath, quarterly);
      const identityPath = join(preparation, "identity-intake.json");
      const identity = JSON.parse(readFileSync(identityPath, "utf8"));
      identity.fundSourceReceiptSha256 = sha256(receiptBytes);
      const identitySha = json(identityPath, identity);
      const catalogPath = join(preparation, "catalog-intake.json");
      const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
      catalog.intakeSha256 = identitySha;
      json(catalogPath, catalog);
      assert.throws(() => packHostedPublicPreparation("2027q1", archive), /fund roster failed replay/);
    }
  }
});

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

  const embedded = packHostedPublicPreparation(quarter, source);
  const legacy = JSON.parse(gunzipSync(embedded).toString("utf8"));
  delete legacy.calendarData;
  const packed = gzipSync(Buffer.from(encode(legacy)));
  const stored = { bytes: packed, sha256: sha256(packed) };
  validateHostedPublicPreparation(quarter, packed);
  const calendarPath = "research/valuation/prospective-calendar.json";
  const originalCalendar = readFileSync(calendarPath);
  const extension = JSON.parse(originalCalendar.toString("utf8"));
  extension.through = "2029-12-31";
  write(calendarPath, encode(extension));
  assert.throws(() => validateHostedPublicPreparation(quarter, packed), /not retained/);
  assert.throws(() => validateHostedPublicPreparation(quarter, embedded), /not retained/);
  write(`research/valuation/calendar-custody/${sha256(originalCalendar)}.json`, originalCalendar);
  validateHostedPublicPreparation(quarter, packed);
  const changed = { ...extension, closed: [...extension.closed, "2027-01-04"] };
  write(calendarPath, encode(changed));
  assert.throws(() => validateHostedPublicPreparation(quarter, packed));
  write(calendarPath, encode(extension));
  const futurePreparation = packHostedPublicPreparation(quarter, source);
  write(calendarPath, encode({ ...extension, through: "2030-12-31" }));
  validateHostedPublicPreparation(quarter, futurePreparation);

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
  assert.throws(() => validateHostedPublicPreparation("2027q1", packed));

  const offSession = join(directory, "off-session-fixture");
  fixture(offSession, "2026-12-30T15:00:00.000Z");
  assert.throws(() => packHostedPublicPreparation(quarter, join(offSession, "source")), /same-session preparation/);
});

test("private Postgres preserves immutable preparations and restores a recurring capture after review", {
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
    await client.query(readFileSync(join(repo, "drizzle/0027_valuation_research_public_capture.sql"), "utf8"));
    const regularMigration = readFileSync(join(repo, "drizzle/0038_valuation_research_regular_preparations.sql"), "utf8");
    await client.query(regularMigration);
    await client.query(regularMigration);
  } finally {
    await client.end();
  }

  const directory = mkdtempSync(join(tmpdir(), "amber-hosted-store-test-"));
  const previous = process.cwd();
  t.after(() => {
    process.chdir(previous);
    rmSync(directory, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-31T16:00:00.000Z") });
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

  // Independent regular evidence supersedes the early fallback at first selection.
  t.mock.timers.setTime(Date.parse("2026-12-31T18:30:00.000Z"));
  const regularSource = fixture(join(directory, "regular"), "2026-12-31T18:00:00.000Z");
  renameSync(join(regularSource, "decision-backup"), join(regularSource, "decision"));
  const regular = packHostedPublicPreparation(quarter, regularSource, "regular");
  await assert.rejects(saveHostedPublicPreparation(quarter, archived.bytes, "regular"), /within four hours/);
  assert.equal((await saveHostedPublicPreparation(quarter, regular, "regular")).status, "stored");
  const timestamps = new Client({ connectionString: database.href });
  await timestamps.connect();
  try {
    // A row recorded after the close must never displace the early backup.
    await timestamps.query("update valuation_research_regular_preparations set recorded_at = $2 where quarter = $1", [quarter, "2026-12-31T21:01:00Z"]);
    assert.equal((await selectHostedPublicPreparation(quarter))?.sha256, archived.sha256);
    // Reset the disposable fixture to exercise an independent on-time selection.
    await timestamps.query("delete from valuation_research_preparation_selections where quarter = $1", [quarter]);
    await timestamps.query("update valuation_research_regular_preparations set recorded_at = $2 where quarter = $1", [quarter, "2026-12-31T18:30:00Z"]);
  } finally { await timestamps.end(); }
  const selected = await Promise.all([selectHostedPublicPreparation(quarter), selectHostedPublicPreparation(quarter)]);
  assert.deepEqual(selected.map((result) => result?.sha256), [sha256(regular), sha256(regular)]);
  assert.equal((await loadSelectedHostedPublicPreparation(quarter))?.sha256, sha256(regular));
  assert.equal((await loadHostedPublicPreparation(quarter))?.sha256, archived.sha256);
  t.mock.timers.setTime(Date.parse("2026-12-31T21:01:00.000Z"));
  await assert.rejects(saveHostedPublicPreparation(quarter, regular, "regular"), /before the decision close/);

  const march = "2027q1";
  const setTime = (stamp: string) => t.mock.timers.setTime(Date.parse(stamp));
  setTime("2027-03-31T15:30:00.000Z");
  const marchSource = await recurringFixture(join(directory, "march"), true);
  const preparation = packHostedPublicPreparation(march, marchSource);
  assert.equal((await saveHostedPublicPreparation(march, preparation)).status, "stored");
  assert.equal((await selectHostedPublicPreparation(march))?.sha256, sha256(preparation));
  assert.equal((await loadSelectedHostedPublicPreparation(march))?.sha256, sha256(preparation));
  // A later regular candidate cannot change a fallback already chosen for a decision attempt.
  setTime("2027-03-31T17:30:00.000Z");
  const refreshed = await recurringFixture(join(directory, "march-refresh"), true, "2027-03-31T17:00:00.000Z");
  renameSync(join(refreshed, "decision-backup"), join(refreshed, "decision"));
  const refreshedBytes = packHostedPublicPreparation(march, refreshed, "regular");
  assert.equal((await saveHostedPublicPreparation(march, refreshedBytes, "regular")).status, "stored");
  assert.equal((await selectHostedPublicPreparation(march))?.sha256, sha256(preparation));
  const trust = { calendarBytes: readFileSync("research/valuation/prospective-calendar.json"),
    quarterRegistrationBytes: readFileSync(join(marchSource, "quarter-registration.json")) };
  const primary = JSON.parse(trust.quarterRegistrationBytes.toString("utf8")).primary;
  const decision = { date: "2027-03-31", closeAt: primary.decisionClose };
  const entry = { date: "2027-04-01", closeAt: primary.entryClose };
  setTime("2027-03-31T20:30:00.000Z");
  const frozenAt = new Date().toISOString();
  const forecast = encode({ rows: [{ securityId: "ISIN:US0000000001", ticker: "FIX" }],
    freeze: { frozenAt, entry, shadowRegistrationSha256: sha256(encode(primary)) } });
  const forecastDirectory = join(marchSource, "decision/steps/forecast");
  write(join(forecastDirectory, "decision-forecast-ledger.json"), forecast);
  json(join(forecastDirectory, "decision-forecast-intake.json"), { decision, frozenAt, forecastLedgerSha256: sha256(forecast) });
  const decided = await savePublicCaptureRecord(march, "decision", null,
    packPublicCaptureBundle(march, marchSource, "decision", {}, trust), trust);
  const baseline = capturePublicSnapshotManifest(marchSource);
  setTime("2027-04-01T20:30:00.000Z");
  write(join(marchSource, "entry/price-attempts/attempt-first/raw.json"), "retained reply");
  const entered = await savePublicCaptureRecord(march, "entry", decided.sha256,
    packPublicCaptureBundle(march, marchSource, "entry", baseline, trust), trust);

  setTime("2027-04-20T20:00:00.000Z");
  const lateMac = join(directory, "late-mac");
  const absentLocalSources = join(directory, "absent-local-roster");
  await runPublicHostedCapture(lateMac, absentLocalSources, march);
  assert.deepEqual(capturePublicSnapshotManifest(lateMac), capturePublicSnapshotManifest(marchSource));
  assert.ok(existsSync(join(lateMac, "decision-backup/fund-sources/spy-sponsor-holdings.xlsx")));
  await runPublicHostedCapture(lateMac, absentLocalSources, march);
  assert.equal((await publicCaptureHead(march))?.sha256, entered.sha256);
});
