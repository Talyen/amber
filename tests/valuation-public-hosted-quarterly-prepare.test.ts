import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { test } from "node:test";

test("quarterly hosted preparation retries six funds, freezes them, and permits a formation-day fallback", (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-quarterly-hosted-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workbook = join(root, "spy.xlsx");
  const python = `
from zipfile import ZipFile
import sys
strings = ["Ticker Symbol:", "SPY", "Holdings:", "As of 30-Mar-2027", "Ticker", "Identifier", "Local Currency", "FSPY", "000000003", "USD"]
cells = {"A2": 0, "B2": 1, "A3": 2, "B3": 3, "B5": 4, "C5": 5, "H5": 6, "B6": 7, "C6": 8, "H6": 9}
with ZipFile(sys.argv[1], "w") as z:
    z.writestr("xl/workbook.xml", '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="holdings" r:id="rId1"/></sheets></workbook>')
    z.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
    z.writestr("xl/sharedStrings.xml", "<sst>" + "".join("<si><t>" + item + "</t></si>" for item in strings) + "</sst>")
    rows = []
    for n in [2, 3, 5, 6]:
        selected = "".join('<c r="' + key + '" t="s"><v>' + str(value) + "</v></c>" for key, value in cells.items() if key[1:] == str(n))
        rows.append('<row r="' + str(n) + '">' + selected + "</row>")
    z.writestr("xl/worksheets/sheet1.xml", "<worksheet><sheetData>" + "".join(rows) + "</sheetData></worksheet>")
`;
  const xlsx = spawnSync("python3", ["-c", python, workbook], { encoding: "utf8" });
  assert.equal(xlsx.status, 0, xlsx.stderr);
  const sources: Record<string, string> = {};
  const add = (url: string, data: string | Buffer) => { sources[url] = Buffer.from(data).toString("base64"); };
  const funds = [
    { ticker: "IJR", cik: "1100663", series: "S000004313", classId: 1, name: "Fixture Small", symbol: "FSML" },
    { ticker: "SPSM", cik: "1064642", series: "S000041317", classId: 1, name: "Fixture Small", symbol: "FSML" },
    { ticker: "IJH", cik: "1100663", series: "S000004307", classId: 2, name: "Fixture Mid", symbol: "FMID" },
    { ticker: "MDY", cik: "936958", series: null, classId: 2, name: "Fixture Mid", symbol: "FMID" },
    { ticker: "SPY", cik: "884394", series: null, classId: 3, name: "Fixture Large", symbol: "FSPY" },
    { ticker: "IVV", cik: "1100663", series: "S000004310", classId: 3, name: "Fixture Large", symbol: "FSPY" },
  ];
  for (const [position, fund] of funds.entries()) {
    const accession = `0001234567-27-${String(position + 1).padStart(6, "0")}`;
    const directory = `https://www.sec.gov/Archives/edgar/data/${fund.cik}/${accession.replaceAll("-", "")}/`;
    const searchId = fund.series ?? fund.cik.padStart(10, "0");
    const catalog = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${searchId}&type=NPORT-P&owner=exclude&count=20&output=atom`;
    add(catalog, `<feed><entry><updated>2027-03-25T12:00:00-04:00</updated><content><filing-type>NPORT-P</filing-type><accession-number>${accession}</accession-number><filing-href>${directory}${accession}-index.htm</filing-href></content></entry></feed>`);
    add(`${directory}${accession}-index.htm`, `>Accepted</div><div class="info">2027-03-25 12:00:00</div>>Period of Report</div><div class="info">2026-12-31</div><a href="${new URL("primary_doc.xml", directory).pathname}">XML</a>`);
    const cusip = String(fund.classId).padStart(9, "0");
    add(directory + "primary_doc.xml", `<formData><regCik>${fund.cik.padStart(10, "0")}</regCik><seriesId>${fund.series ?? ""}</seriesId><repPdDate>2026-12-31</repPdDate><invstOrSec><name>${fund.name}</name><cusip>${cusip}</cusip><assetCat>EC</assetCat><payoffProfile>Long</payoffProfile><valUSD>100</valUSD><pctVal>100</pctVal><balance>10</balance><units>NS</units><curCd>USD</curCd><fairValLevel>1</fairValLevel><identifiers><ticker value="${fund.symbol}"/></identifiers></invstOrSec></formData>`);
  }
  add("https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-spy.xlsx", readFileSync(workbook));
  add("https://www.sec.gov/files/company_tickers_exchange.json", JSON.stringify({
    fields: ["cik", "name", "ticker", "exchange"], data: [
      [1, "Fixture Small", "FSML", "Nasdaq"], [2, "Fixture Mid", "FMID", "NYSE"], [3, "Fixture Large", "FSPY", "NYSE"],
    ],
  }));
  const master = gzipSync(`Last Data Received: 2027-03-30\nCIK|Company Name|Form Type|Date Filed|Filename\n---\n1|Fixture Small|10-K|2027-03-25|edgar/data/1/0000000001-27-000001.txt\n2|Fixture Mid|10-K|2027-03-25|edgar/data/2/0000000002-27-000001.txt\n3|Fixture Large|10-K|2027-03-25|edgar/data/3/0000000003-27-000001.txt\n`);
  for (const [year, quarter] of [[2026, 4], [2027, 1]]) {
    add(`https://www.sec.gov/Archives/edgar/full-index/${year}/QTR${quarter}/master.gz`, master);
  }
  for (const [cik, ticker, exchange] of [[1, "FSML", "Nasdaq"], [2, "FMID", "NYSE"], [3, "FSPY", "NYSE"]] as const) {
    const id = String(cik).padStart(10, "0");
    add(`https://data.sec.gov/submissions/CIK${id}.json`, JSON.stringify({
      cik, sic: "7372", tickers: [ticker], exchanges: [exchange],
      filings: { recent: {
        accessionNumber: [`${id}-27-000001`, `${id}-26-000001`, `${id}-25-000001`],
        form: ["10-K", "10-K", "10-K"], reportDate: ["2026-12-31", "2025-12-31", "2024-12-31"],
        filingDate: ["2027-03-25", "2026-03-01", "2025-03-01"],
        acceptanceDateTime: ["2027-03-25T16:00:00Z", "2026-03-01T12:00:00Z", "2025-03-01T12:00:00Z"],
        primaryDocument: ["one.htm", "two.htm", "three.htm"],
      } },
    }));
  }
  const input = join(root, "responses.json");
  writeFileSync(input, JSON.stringify(sources));
  const preload = join(root, "clock-and-sources.mjs");
  writeFileSync(preload, `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    const NativeDate = Date, marker = process.env.AMBER_FIXTURE_CUTOFF_MARKER;
    const clock = () => NativeDate.parse(marker && existsSync(marker) ? "2027-03-31T20:00:00Z" : process.env.AMBER_FIXTURE_CLOCK);
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(args.length ? args[0] : clock()); }
      static now() { return clock(); }
    };
    if (marker && process.argv[1]?.endsWith("valuation-research-prospective-issuer-catalogs.ts")) {
      process.on("exit", (code) => { if (code === 0) writeFileSync(marker, "finished"); });
    }
    const sources = JSON.parse(readFileSync(process.env.AMBER_FIXTURE_RESPONSES, "utf8"));
    globalThis.fetch = async (url) => {
      if (process.env.AMBER_FIXTURE_MISSING_SPY && String(url).includes("CIK=0000884394")) {
        return new Response("Unavailable", { status: 503 });
      }
      return sources[String(url)] ? new Response(Buffer.from(sources[String(url)], "base64"), { status: 200 }) :
        new Response("Missing fixture", { status: 404 });
    };
  `);
  const cli = resolve("scripts/valuation-research-public-hosted-quarterly-prepare.ts");
  function run(command: string, archive: string, clock: string, missing = false, cutoffMarker = "") {
    return spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      cli, command, "2027q1", archive], { encoding: "utf8", timeout: 25_000,
      env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        AMBER_FIXTURE_CLOCK: clock, AMBER_FIXTURE_RESPONSES: input, AMBER_FIXTURE_MISSING_SPY: missing ? "1" : "",
        AMBER_FIXTURE_CUTOFF_MARKER: cutoffMarker } });
  }
  const archive = join(root, "six-fund");
  const notReady = run("register", archive, "2027-03-30T14:00:00Z", true);
  assert.notEqual(notReady.status, 0);
  assert.match(notReady.stderr, /Large-cap roster sources unavailable/);
  assert.ok(!existsSync(join(archive, "quarter-registration.json")));
  assert.ok(!existsSync(join(archive, "fund-source-work")));
  const registered = run("register", archive, "2027-03-30T14:00:00Z");
  assert.equal(registered.status, 0, registered.stderr);
  assert.equal(JSON.parse(registered.stdout).funds, 6);
  const beforeDecision = run("prepare", archive, "2027-03-30T15:00:00Z");
  assert.notEqual(beforeDecision.status, 0);
  assert.match(beforeDecision.stderr, /registered decision session/);
  const prepared = run("prepare", archive, "2027-03-31T15:00:00Z");
  assert.equal(prepared.status, 0, prepared.stderr);
  const target = join(archive, "decision-backup");
  assert.ok(existsSync(join(target, "fund-sources", "spy-sponsor-holdings.xlsx")));
  assert.equal(JSON.parse(readFileSync(join(target, "catalog-intake.json"), "utf8")).archivedCatalogs, 3);
  const registration = readFileSync(join(archive, "quarter-registration.json"));
  const repeated = run("prepare", archive, "2027-03-31T16:00:00Z");
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(readFileSync(join(archive, "quarter-registration.json")), registration);
  rmSync(join(archive, "fund-source-work"), { recursive: true });
  const restoredRegistration = run("register", archive, "2027-03-31T16:00:00Z");
  assert.equal(restoredRegistration.status, 0, restoredRegistration.stderr);
  assert.equal(JSON.parse(restoredRegistration.stdout).funds, 6);
  const restoredPreparation = run("prepare", archive, "2027-03-31T16:00:00Z");
  assert.equal(restoredPreparation.status, 0, restoredPreparation.stderr);
  const closed = run("prepare", archive, "2027-03-31T20:00:00Z");
  assert.notEqual(closed.status, 0);
  assert.match(closed.stderr, /must precede the decision close/);

  const fallback = join(root, "fallback");
  const fourFunds = run("register", fallback, "2027-03-31T14:00:00Z", true);
  assert.equal(fourFunds.status, 0, fourFunds.stderr);
  assert.equal(JSON.parse(fourFunds.stdout).funds, 4);
  assert.equal(JSON.parse(readFileSync(join(fallback, "quarter-registration.json"), "utf8")).fundReceipt.largeCap.status, "unavailable");
  const fallbackPreparation = run("prepare", fallback, "2027-03-31T15:00:00Z");
  assert.equal(fallbackPreparation.status, 0, fallbackPreparation.stderr);
  assert.equal(JSON.parse(readFileSync(join(fallback, "decision-backup", "catalog-intake.json"), "utf8")).archivedCatalogs, 2);

  const late = join(root, "late");
  assert.equal(run("register", late, "2027-03-30T14:00:00Z").status, 0);
  const crossed = run("prepare", late, "2027-03-31T19:59:00Z", false, join(root, "cutoff"));
  assert.notEqual(crossed.status, 0);
  assert.match(crossed.stderr, /must precede the decision close/);
  assert.ok(!existsSync(join(late, "decision-backup")));
  assert.ok(existsSync(join(late, "quarter-registration.json")));
});
