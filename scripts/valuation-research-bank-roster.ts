import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readNportRoster } from "./valuation-research-roster.ts";
import { filingAvailableAt, type ExchangeSession } from "./valuation-research-time.ts";

type Registration = { schemaVersion: number; fund: string; cik: string; seriesId: string;
  formationClockRegistrationSha256: string; catalogs: Record<string, string>;
  sources: { accession: string; filingSha256: string }[] };
type Catalog = { accessionNumber: string[]; acceptanceDateTime: string[]; filingDate: string[];
  reportDate: string[]; form: string[]; primaryDocument: string[] };
type LegacySchedule = { stockValueUsd: number;
  equities: { name: string; filedName: string; filedIndustry: string; shares: number; valueUsd: number }[] };

const objectDirectory = ".valuation-backtest/snapshots/objects";
const clockPath = "research/valuation/reinvestment-input-registration.json";
const legacyReader = new URL("./read-valuation-kre-2014-roster.py", import.meta.url);
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;

function preserve(bytes: Buffer) {
  const digest = sha256(bytes);
  const path = join(objectDirectory, digest);
  if (existsSync(path)) assert.equal(sha256(readFileSync(path)), digest);
  else writeFileSync(path, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}

function priorQuarterEnd({ date }: ExchangeSession) {
  const [year, month] = date.split("-").map(Number);
  assert.equal(month % 3, 0);
  return new Date(Date.UTC(year, month - 3, 0)).toISOString().slice(0, 10);
}

function recover(registrationPath: string, sourceDirectory: string) {
  const registrationBytes = readFileSync(registrationPath);
  const registration = parse<Registration>(registrationBytes);
  assert.equal(registration.schemaVersion, 1);
  assert.equal(registration.fund, "KRE");
  assert.equal(registration.cik, "0001064642");
  const clocks = readFileSync(clockPath);
  assert.equal(sha256(clocks), registration.formationClockRegistrationSha256);
  const { formations } = parse<{ formations: { decisionAt: string }[] }>(clocks);
  assert.equal(formations.length, 8);
  const sessionsByHoldingsDate = new Map(formations.map(({ decisionAt }) => {
    const session = { date: decisionAt.slice(0, 10), closeAt: decisionAt };
    return [priorQuarterEnd(session), session];
  }));
  assert.equal(sessionsByHoldingsDate.size, formations.length);
  assert.equal(registration.sources.length, sessionsByHoldingsDate.size);

  const archives = Object.entries(registration.catalogs).map(([name, digest]) => {
    assert.match(name, /^CIK0001064642-submissions-\d{3}\.json$/);
    const bytes = readFileSync(join(sourceDirectory, name));
    assert.equal(sha256(bytes), digest);
    preserve(bytes);
    const catalog = parse<Catalog>(bytes);
    return { catalog, digest };
  });
  const detail = registration.sources.map(({ accession, filingSha256 }) => {
    assert.match(accession, /^\d{10}-\d{2}-\d{6}$/);
    const found = archives.flatMap(({ catalog, digest }) => catalog.accessionNumber.flatMap((id, i) => id === accession ? [{
      accession, acceptedAt: catalog.acceptanceDateTime[i], publishedAt: catalog.filingDate[i],
      holdingsDate: catalog.reportDate[i], form: catalog.form[i], primary: basename(catalog.primaryDocument[i]), catalogSha256: digest,
    }] : []));
    assert.equal(found.length, 1, `Missing or repeated SEC catalog entry for ${accession}.`);
    const filing = found[0];
    const session = sessionsByHoldingsDate.get(filing.holdingsDate);
    assert.ok(session && filingAvailableAt(filing, session), `${accession} was unavailable at the registered decision close.`);
    const late = filing.form === "NPORT-P";
    assert.ok(late ? filing.primary === "primary_doc.xml" : /^N-(?:Q|CSR|CSRS)$/.test(filing.form) && /^\w+\.htm$/.test(filing.primary));
    const cached = readFileSync(join(sourceDirectory, `${accession}.${late ? "xml" : "htm.gz"}`));
    const raw = late ? cached : gunzipSync(cached);
    assert.equal(sha256(raw), filingSha256);
    let roster;
    if (late) {
      const xml = raw.toString("utf8");
      const general = xml.match(/<genInfo>([\s\S]*?)<\/genInfo>/)?.[1];
      assert.ok(general?.includes(`<seriesId>${registration.seriesId}</seriesId>`) &&
        general.includes(`<regCik>${registration.cik}</regCik>`));
      const reported = readNportRoster(xml);
      assert.equal(reported.period, filing.holdingsDate);
      roster = { identityBasis: "filed-security-identifier", equities: reported.rows.filter(({ disposition }) => disposition === "candidate-equity"),
        nonEquities: reported.rows.filter(({ disposition }) => disposition === "non-equity") };
    } else {
      const parsed = parse<LegacySchedule>(execFileSync("python3", [fileURLToPath(legacyReader), filing.holdingsDate], { input: raw }));
      roster = { identityBasis: "filing-stock-row", equities: parsed.equities.map((row, i) => ({ ...row, sourceRow: i + 1 })) };
      assert.equal(new Set(roster.equities.map(({ filedName }) => filedName)).size, roster.equities.length);
    }
    assert.ok(roster.equities.length);
    const base = `https://www.sec.gov/Archives/edgar/data/${Number(registration.cik)}/${accession.replaceAll("-", "")}`;
    return { decisionAt: session.closeAt, holdingsDate: filing.holdingsDate, accession, form: filing.form,
      acceptedAt: filing.acceptedAt, filedOn: filing.publishedAt, source: `${base}/${filing.primary}`, catalogSha256: filing.catalogSha256,
      filingSha256, compressedFiling: preserve(gzipSync(raw)), ...roster };
  }).sort((a, b) => a.decisionAt.localeCompare(b.decisionAt));
  assert.equal(new Set(detail.map(({ decisionAt }) => decisionAt)).size, sessionsByHoldingsDate.size);
  const summaries = detail.map((row) => ({ decisionAt: row.decisionAt, holdingsDate: row.holdingsDate, accession: row.accession,
    acceptedAt: row.acceptedAt, filedOn: row.filedOn, source: row.source, filingSha256: row.filingSha256,
    compressedFiling: row.compressedFiling, reportedCommonEquityRows: row.equities.length, identityBasis: row.identityBasis,
    commonEquityValueUsd: Math.round(row.equities.reduce((sum, { valueUsd }) => sum + valueUsd * 100, 0)) / 100 }));
  return { schemaVersion: 1, mode: "historical-formation-roster-recovery", fund: registration.fund,
    registrationSha256: sha256(registrationBytes), formationClocksSha256: sha256(clocks),
    sourceCodeSha256: Object.fromEntries([import.meta.url, legacyReader, new URL("./read-valuation-ivv-2014-roster.py", import.meta.url),
      new URL("./valuation-research-roster.ts", import.meta.url), new URL("./valuation-research-time.ts", import.meta.url),
      new URL("./valuation-research-engine-archive.ts", import.meta.url), new URL("../src/lib/market-price.ts", import.meta.url)]
      .map((file) => [basename(fileURLToPath(file)), sha256(readFileSync(fileURLToPath(file)))])),
    formations: summaries, detail: preserve(gzipSync(JSON.stringify(detail) + "\n")) };
}

const [registration, sources, output] = process.argv.slice(2);
if (!registration || !sources || !output || existsSync(output) || process.argv.length !== 5) {
  throw new Error("Use valuation-research-bank-roster.ts REGISTRATION_JSON ORIGINAL_SOURCES NEW_RECEIPT_JSON.");
}
writeFileSync(output, JSON.stringify(recover(registration, sources), null, 2) + "\n", { flag: "wx" });
