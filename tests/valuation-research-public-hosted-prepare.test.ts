import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectHostedPublicPreparation } from "../scripts/valuation-research-public-hosted-prepare.ts";

test("hosted preparation enforces the registered date and refuses changed fund sources", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "amber-hosted-preparation-test-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const archive = join(scratch, "archive");
  let now = Date.parse("2026-12-01T18:00:00Z");
  t.mock.method(Date, "now", () => now);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response("Changed public filing", { status: 200 });
  });
  await assert.rejects(collectHostedPublicPreparation(archive), /registered decision session/);
  now = Date.parse("2026-12-31T21:00:00Z");
  await assert.rejects(collectHostedPublicPreparation(archive), /registered decision session/);
  assert.equal(requests, 0);

  now = Date.parse("2026-12-31T15:30:00Z");
  await assert.rejects(collectHostedPublicPreparation(archive), /pinned fund filing changed/);
  assert.equal(requests, 1);
  assert.deepEqual(readdirSync(archive), []);

  mkdirSync(join(archive, "decision-backup"));
  writeFileSync(join(archive, "decision-backup", "partial"), "existing evidence");
  await assert.rejects(collectHostedPublicPreparation(archive), /incomplete early preparation/);
  assert.deepEqual(readdirSync(join(archive, "decision-backup")), ["partial"]);
  assert.equal(requests, 1);
});

test("hosted preparation runs the real collectors and publishes only a same-session verified archive", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "amber-hosted-collect-fixture-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const metadata = join(scratch, "research", "valuation");
  mkdirSync(metadata, { recursive: true });
  const repository = process.cwd();
  symlinkSync(join(repository, "scripts"), join(scratch, "scripts"));
  symlinkSync(join(repository, "src"), join(scratch, "src"));
  for (const name of ["prospective-calendar.json", "prospective-registration.json"]) {
    writeFileSync(join(metadata, name), readFileSync(join(repository, "research", "valuation", name)));
  }
  const roster = JSON.parse(readFileSync(join(repository, "research/valuation/prospective-universe-screen-2026q4.json"), "utf8"));
  const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const sources: Record<string, string> = {};
  function register(url: string, bytes: string | Buffer) {
    sources[url] = Buffer.from(bytes).toString("base64");
    return digest(bytes);
  }
  for (const fund of roster.funds) {
    const small = fund.ticker === "IJR" || fund.ticker === "SPSM";
    const name = small ? "Fixture Small" : "Fixture Mid";
    const ticker = small ? "FSML" : "FMID";
    const cusip = small ? "000000001" : "000000002";
    const accepted = new Date(Date.parse(fund.acceptedAt) - 5 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
    const index = `<div>Accepted</div><div class="info">${accepted}</div><a href="${new URL("primary_doc.xml", fund.directory).pathname}"></a>`;
    const excluded = fund.ticker === "SPSM"
      ? "<invstOrSec><name>FERROGLOBE REP + WRNTY INS TRU</name><cusip>000000000</cusip><valUSD>0</valUSD><fairValLevel>3</fairValLevel></invstOrSec>"
      : "";
    const xml = `<fund><regCik>${fund.cik.padStart(10, "0")}</regCik>${fund.series ? `<seriesId>${fund.series}</seriesId>` : ""}<repPdDate>2026-09-30</repPdDate><invstOrSec><name>${name}</name><cusip>${cusip}</cusip><assetCat>EC</assetCat><payoffProfile>Long</payoffProfile><valUSD>100</valUSD><pctVal>1</pctVal><identifiers><ticker value="${ticker}"/></identifiers></invstOrSec>${excluded}</fund>`;
    fund.indexSha256 = register(new URL(fund.accession + "-index.htm", fund.directory).href, index);
    fund.filingSha256 = register(new URL("primary_doc.xml", fund.directory).href, xml);
  }
  const rosterBytes = JSON.stringify(roster, null, 2) + "\n";
  writeFileSync(join(metadata, "prospective-universe-screen-2026q4.json"), rosterBytes);
  const registration = JSON.parse(readFileSync(join(repository, "research/valuation/prospective-public-shadow-registration-2026q4.json"), "utf8"));
  registration.fundRosterReceiptSha256 = digest(rosterBytes);
  writeFileSync(join(metadata, "prospective-public-shadow-registration-2026q4.json"), JSON.stringify(registration));
  register("https://www.sec.gov/files/company_tickers_exchange.json", JSON.stringify({
    fields: ["cik", "name", "ticker", "exchange"], data: [
      [1, "Fixture Small", "FSML", "Nasdaq"], [2, "Fixture Mid", "FMID", "NYSE"],
    ],
  }));
  const master = gzipSync(`Last Data Received: 2026-12-30\nCIK|Company Name|Form Type|Date Filed|Filename\n---\n1|Fixture Small|10-K|2026-11-01|edgar/data/1/0000000001-26-000001.txt\n2|Fixture Mid|10-K|2026-11-01|edgar/data/2/0000000002-26-000001.txt\n`);
  for (const quarter of [3, 4]) register(`https://www.sec.gov/Archives/edgar/full-index/2026/QTR${quarter}/master.gz`, master);
  for (const [cik, ticker, exchange] of [[1, "FSML", "Nasdaq"], [2, "FMID", "NYSE"]] as const) {
    const padded = String(cik).padStart(10, "0");
    const years = [2025, 2024, 2023];
    register(`https://data.sec.gov/submissions/CIK${padded}.json`, JSON.stringify({
      cik, sic: "7372", tickers: [ticker], exchanges: [exchange],
      filings: { recent: {
        accessionNumber: [`${padded}-26-000001`, `${padded}-25-000001`, `${padded}-24-000001`],
        form: ["10-K", "10-K", "10-K"], reportDate: years.map((year) => `${year}-12-31`),
        filingDate: ["2026-11-01", "2025-03-01", "2024-03-01"],
        acceptanceDateTime: ["2026-11-01T12:00:00Z", "2025-03-01T12:00:00Z", "2024-03-01T12:00:00Z"],
        primaryDocument: ["one.htm", "two.htm", "three.htm"],
      } },
    }));
  }
  const inputs = join(scratch, "sources.json");
  writeFileSync(inputs, JSON.stringify(sources));
  const preload = join(scratch, "preload.mjs");
  writeFileSync(preload, `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    const sources = JSON.parse(readFileSync(process.env.AMBER_HOSTED_FIXTURE, "utf8"));
    const marker = process.env.AMBER_HOSTED_CUTOFF_MARKER;
    Date.now = () => Date.parse(marker && existsSync(marker) ? "2026-12-31T21:00:00Z" : process.env.AMBER_HOSTED_CLOCK);
    if (marker && process.argv[1]?.endsWith("valuation-research-prospective-issuer-catalogs.ts")) {
      process.on("exit", (code) => { if (code === 0) writeFileSync(marker, "finished"); });
    }
    globalThis.fetch = async (url) => sources[String(url)]
      ? new Response(Buffer.from(sources[String(url)], "base64"), { status: 200 })
      : new Response("Unexpected fixture URL", { status: 404 });
  `);
  const archive = join(scratch, "archive");
  const moduleUrl = pathToFileURL(join(repository, "scripts/valuation-research-public-hosted-prepare.ts")).href;
  const program = `const { collectHostedPublicPreparation } = await import(${JSON.stringify(moduleUrl)}); await collectHostedPublicPreparation(process.argv[1]);`;
  const run = (clock: string, target = archive, cutoffMarker = "") => spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
    "--experimental-strip-types", "--input-type=module", "--eval", program, target], {
    cwd: scratch, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      AMBER_HOSTED_FIXTURE: inputs, AMBER_HOSTED_CLOCK: clock, AMBER_HOSTED_CUTOFF_MARKER: cutoffMarker },
  });
  const actual = run("2026-12-31T15:30:00Z");
  assert.equal(actual.status, 0, actual.stderr);
  const root = join(archive, "decision-backup");
  const catalog = JSON.parse(readFileSync(join(root, "catalog-intake.json"), "utf8"));
  assert.equal(catalog.archivedCatalogs, 2);
  const firstBytes = readFileSync(join(root, "identity-intake.json"));
  const repeated = run("2026-12-31T15:45:00Z");
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(readFileSync(join(root, "identity-intake.json")), firstBytes);
  const outside = run("2026-12-01T15:30:00Z");
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /registered decision session/);
  const lateArchive = join(scratch, "late");
  const late = run("2026-12-31T20:59:00Z", lateArchive, join(scratch, "collector-finished"));
  assert.notEqual(late.status, 0);
  assert.match(late.stderr, /registered decision session/);
  assert.ok(!existsSync(join(lateArchive, "decision-backup")));
  assert.deepEqual(readdirSync(lateArchive), []);
});
