import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { filingIdentity, issuerNameKey } from "./valuation-research-pilot.ts";
import { readNportValuations } from "./valuation-research-roster.ts";
import { readSecSubmissions, secQuarterArchives, tsv, type SecSubmission } from "./valuation-research-sec.ts";
import { filingAvailableAt, type ExchangeSession } from "./valuation-research-time.ts";

type Archived = { sha256: string; bytes: number };
type Receipt = { fund: string; detail: Archived };
type Equity = { name: string; securityId?: string; sourceRow?: number; shares?: number; valueUsd: number };
type Roster = { decisionAt: string; holdingsDate: string; accession: string; acceptedAt: string; filedOn: string;
  compressedFiling: Archived; equities: Equity[] };
type RegulatoryHolding = { securityId?: string; sourceRow?: number; fundFiledName: string; status: string;
  candidates: { rssd: string; filedLegalName: string; filedShortName: string }[] };
type RegulatoryFormation = { decisionAt: string; reportingPeriod: string; holdings: RegulatoryHolding[] };
type RegulatoryReceipt = Receipt & { rosterReceiptSha256: string; sources: Record<string, { archive: Archived }> };
type MarketRow = { date: string; act_symbol: string; close: string; volume: string; security_name: string | null;
  listing_exchange: string | null; is_etf: string | null; is_test_issue: string | null };
type MarketPage = { query_execution_status: string; sql_query: string; rows: MarketRow[] };

const archive = ".valuation-backtest/snapshots/objects";
const revision = "slqdfati3pid08mhdgcva29g1a5mfshh";
const taxReader = new URL("./read-valuation-bank-tax-ids.py", import.meta.url);
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const securityKey = ({ securityId, sourceRow }: Equity | RegulatoryHolding) => securityId ?? sourceRow;
const taxId = (value?: string) => value && /^\d{1,9}$/.test(value) && Number(value) > 0 && Number(value) < 999999999
  ? value.padStart(9, "0") : undefined;
const marketName = ({ security_name, is_etf, is_test_issue }: MarketRow) => security_name && is_etf !== "1" && is_test_issue !== "1"
  ? issuerNameKey(security_name.replace(/\b(common\s+(?:stock|shares)|ordinary\s+shares|new\s+common)\b.*$/i, "")) : null;

function archived({ sha256: digest, bytes: size }: Archived) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(archive, digest));
  assert.equal(bytes.length, size);
  assert.equal(sha256(bytes), digest);
  return bytes;
}

function readMarket(directories: string[], date: string) {
  const directory = directories.find((dir) => existsSync(join(dir, `${date}-dolt-01.json`)));
  if (!directory) return null;
  const files = readdirSync(directory).filter((file) => new RegExp(`^${date}-dolt-\\d{2}\\.json$`).test(file)).sort();
  const rows = new Map<string, MarketRow>();
  const sources: Record<string, string> = {};
  let after = "";
  for (const [index, file] of files.entries()) {
    assert.equal(file, `${date}-dolt-${String(index + 1).padStart(2, "0")}.json`);
    const bytes: Buffer = readFileSync(join(directory, file));
    const page: MarketPage = parse<MarketPage>(bytes);
    const query = `SELECT o.act_symbol,o.date,o.close,o.volume,s.security_name,s.listing_exchange,s.is_etf,s.is_test_issue FROM ohlcv AS OF '${revision}' o LEFT JOIN symbol AS OF '${revision}' s ON o.act_symbol=s.act_symbol WHERE o.date='${date}' AND o.volume>0 AND o.act_symbol>${JSON.stringify(after)} ORDER BY o.act_symbol LIMIT 500`;
    assert.equal(page.sql_query, query);
    assert.equal(page.query_execution_status, "Success");
    assert.ok(index === files.length - 1 ? page.rows.length < 500 : page.rows.length === 500);
    for (const row of page.rows) {
      assert.ok(row.act_symbol && row.date === date && Number(row.volume) > 0 && !rows.has(row.act_symbol));
      rows.set(row.act_symbol, row);
    }
    after = page.rows.at(-1)?.act_symbol ?? after;
    const digest = sha256(bytes);
    const original = join(archive, digest);
    if (!existsSync(original)) linkSync(join(directory, file), original);
    sources[file] = digest;
  }
  assert.ok(rows.size);
  return { rows, byName: Map.groupBy(rows.values(), marketName), sources };
}

function linkQuote(equity: Equity, mark: number | undefined, holdings: ReturnType<typeof readMarket>, formation: ReturnType<typeof readMarket>) {
  if (!holdings || !formation) return { status: "incomplete-market-session-archive" } as const;
  if (!(mark && mark > 0 && Number.isFinite(mark))) return { status: "missing-filed-common-equity-mark" } as const;
  const name = issuerNameKey(equity.name);
  const candidates = (holdings.byName.get(name) ?? []).filter(({ close }) => Math.abs(Number(close) - mark) <= 0.01000001);
  if (candidates.length !== 1) return { status: candidates.length ? "ambiguous-holdings-mark" : "unmatched-holdings-mark", mark } as const;
  const held = candidates[0];
  const close = formation.rows.get(held.act_symbol);
  if (!close || marketName(close) !== name || !held.listing_exchange || close.listing_exchange !== held.listing_exchange ||
      !(Number(close.close) > 0)) return { status: "missing-matching-decision-close", mark, ticker: held.act_symbol } as const;
  return { status: "dated-market-archive-close", mark, ticker: held.act_symbol, exchange: close.listing_exchange,
    holdingsClose: Number(held.close), decisionClose: Number(close.close), decisionVolume: Number(close.volume) } as const;
}

async function secIdentity(paths: string[], session: ExchangeSession) {
  const catalog = await readSecSubmissions(paths, session);
  const headers = [...catalog.values()].filter(({ form, periodEnd }) => /^(10-Q|10-K)$/.test(form) &&
    Date.parse(session.date) - Date.parse(periodEnd) <= 470 * 86_400_000);
  const byName = filingIdentity(headers, session);
  const filingIds = new Set(headers.map(({ accession }) => accession));
  const employerByFiling = new Map<string, string>();
  for (const file of paths) await tsv(file, "sub.txt", (row, columns) => {
    assert.ok(columns.ein >= 0);
    const accession = row[columns.adsh];
    const employer = taxId(row[columns.ein]);
    if (filingIds.has(accession) && employer) {
      const prior = employerByFiling.get(accession);
      assert.ok(!prior || prior === employer, `Conflicting tax identifiers for ${accession}.`);
      employerByFiling.set(accession, employer);
    }
  });
  const byEmployer = Map.groupBy(headers.filter(({ accession }) => employerByFiling.has(accession)),
    ({ accession }) => employerByFiling.get(accession)!);
  const byCik = Map.groupBy(headers, ({ cik }) => cik);
  return { byName, byEmployer, byCik, employerByFiling };
}

function matchIssuer(regulatory: RegulatoryHolding, period: string, employerIds: Map<string, string | null>,
  sec: Awaited<ReturnType<typeof secIdentity>>) {
  if (regulatory.status !== "unique-consolidated-report-lead") return { status: regulatory.status };
  const [candidate] = regulatory.candidates;
  const { rssd, filedLegalName, filedShortName } = candidate;
  const names = [regulatory.fundFiledName, filedLegalName, filedShortName].filter(Boolean);
  const nameCiks = [...new Set(names.flatMap((name) => [...(sec.byName.get(issuerNameKey(name))?.keys() ?? [])]))].sort();
  const employer = employerIds.get(rssd);
  const idCiks = [...new Set((employer ? sec.byEmployer.get(employer) ?? [] : []).map(({ cik }) => cik))].sort();
  const context = { rssd, nameCiks, idCiks };
  if (!employer) return { ...context, status: "regulatory-tax-id-unavailable" } as const;
  if (idCiks.length !== 1) return { ...context, status: idCiks.length ? "ambiguous-sec-tax-id" : "no-dated-sec-tax-id-match" } as const;
  if (nameCiks.length === 0) return { ...context, status: "tax-id-lead-without-filed-name-corroboration" } as const;
  if (nameCiks.length !== 1 || nameCiks[0] !== idCiks[0]) return { ...context, status: "name-and-tax-id-disagree" } as const;
  const issuerFilings = sec.byCik.get(idCiks[0])!.toSorted((a, b) => b.periodEnd.localeCompare(a.periodEnd) ||
    Date.parse(b.acceptedAt ?? b.filed) - Date.parse(a.acceptedAt ?? a.filed) || b.accession.localeCompare(a.accession));
  const [latest] = issuerFilings;
  if (sec.employerByFiling.get(latest.accession) !== employer) return { ...context, status: "latest-sec-filing-tax-id-unconfirmed" } as const;
  const filing: SecSubmission = { ...latest, archive: basename(latest.archive) };
  const samePeriod = issuerFilings.find(({ periodEnd, accession }) => periodEnd === period && sec.employerByFiling.get(accession) === employer);
  return { ...context, status: "corroborated-sec-cik-to-consolidated-rssd", filing,
    samePeriodAccession: samePeriod?.accession ?? null } as const;
}

async function recover(rosterPath: string, regulatoryPath: string, earlySec: string, lateSec: string, marketDirectories: string[]) {
  const rosterBytes = readFileSync(rosterPath);
  const regulatoryBytes = readFileSync(regulatoryPath);
  const rosterReceipt = parse<Receipt>(rosterBytes);
  const regulatoryReceipt = parse<RegulatoryReceipt>(regulatoryBytes);
  assert.equal(rosterReceipt.fund, "KRE");
  assert.equal(regulatoryReceipt.fund, "KRE");
  assert.equal(regulatoryReceipt.rosterReceiptSha256, sha256(rosterBytes));
  const roster = parse<Roster[]>(gunzipSync(archived(rosterReceipt.detail)));
  const regulatory = parse<RegulatoryFormation[]>(gunzipSync(archived(regulatoryReceipt.detail)));
  assert.equal(roster.length, regulatory.length);
  const marketSessions = new Map<string, ReturnType<typeof readMarket>>();
  const marketSources: Record<string, string> = {};
  for (const day of new Set(roster.flatMap(({ holdingsDate, decisionAt }) => [holdingsDate, decisionAt.slice(0, 10)]))) {
    const market = readMarket(marketDirectories, day);
    marketSessions.set(day, market);
    if (market) Object.assign(marketSources, market.sources);
  }
  const secSources: Record<string, { sha256: string; source: string }> = {};
  const details = [];
  for (const [index, date] of roster.entries()) {
    const reports = regulatory[index];
    assert.equal(date.decisionAt, reports.decisionAt);
    assert.equal(date.holdingsDate, reports.reportingPeriod);
    const session = { date: date.decisionAt.slice(0, 10), closeAt: date.decisionAt };
    assert.ok(filingAvailableAt({ ...date, publishedAt: date.filedOn }, session));
    const links = new Map(reports.holdings.map((entry) => [securityKey(entry), entry]));
    assert.equal(date.equities.length, links.size);
    const rssds = reports.holdings.filter(({ status }) => status === "unique-consolidated-report-lead").map(({ candidates }) => candidates[0].rssd);
    assert.ok(rssds.length);
    const employers = new Map(Object.entries(parse<Record<string, string | null>>(execFileSync("python3", [fileURLToPath(taxReader),
      date.holdingsDate.replaceAll("-", ""), ...new Set(rssds)], { input: archived(regulatoryReceipt.sources[date.holdingsDate].archive) }))));
    const paths = secQuarterArchives(date.holdingsDate < "2016" ? earlySec : lateSec, session.date, 4);
    for (const path of paths) {
      const file = basename(path);
      if (!secSources[file]) {
        const digest = sha256(readFileSync(path));
        const original = join(archive, digest);
        if (!existsSync(original)) linkSync(path, original);
        secSources[file] = { sha256: digest, source: `https://www.sec.gov/files/dera/data/financial-statement-data-sets/${file}` };
      }
    }
    const filings = await secIdentity(paths, session);
    const marks = date.equities.some(({ securityId }) => securityId) ?
      readNportValuations(gunzipSync(archived(date.compressedFiling)).toString("utf8")).levelOneUsdMarks : new Map<string, number>();
    const entries = date.equities.map((equity) => {
      const key = securityKey(equity);
      const report = links.get(key);
      assert.ok(key !== undefined && report && report.fundFiledName === equity.name);
      const identity = matchIssuer(report, date.holdingsDate, employers, filings);
      const mark = equity.securityId ? marks.get(equity.securityId) : equity.shares ? equity.valueUsd / equity.shares : undefined;
      const quote = linkQuote(equity, mark, marketSessions.get(date.holdingsDate)!, marketSessions.get(session.date)!);
      return { key, name: equity.name, identity, quote };
    });
    details.push({ decisionAt: date.decisionAt, holdingsDate: date.holdingsDate, accession: date.accession, entries });
  }
  const json = gzipSync(JSON.stringify(details) + "\n");
  const digest = sha256(json);
  const path = join(archive, digest);
  if (existsSync(path)) archived({ sha256: digest, bytes: json.length });
  else writeFileSync(path, json, { flag: "wx" });
  return { schemaVersion: 1, fund: "KRE", mode: "formation-bank-identity-and-price-evidence",
    rosterReceiptSha256: sha256(rosterBytes), regulatoryReceiptSha256: sha256(regulatoryBytes), marketRevision: revision,
    policy: "Corroboration requires a unique dated SEC CIK by both filed names and the regulator's public entity tax ID, with the same tax ID in the latest original SEC header. RSSDs refer to consolidated reports. Price evidence pairs the prior fund mark to a unique archived positive-volume close and follows its symbol, filed-name key and exchange into the decision date. Older schedules supply filing row IDs and later schedules supply security identifiers. The archived price print and identity evidence precede as-filed finance, corporate-action, benchmark and licensing gates.",
    sourceCodeSha256: Object.fromEntries([import.meta.url, taxReader, ...["engine-archive", "pilot", "roster", "sec", "time"]
      .map((name) => new URL(`./valuation-research-${name}.ts`, import.meta.url))]
      .map((file) => [basename(fileURLToPath(file)), sha256(readFileSync(fileURLToPath(file)))])),
    secSources, marketSources, detail: { sha256: digest, bytes: json.length },
    formations: details.map(({ decisionAt, holdingsDate, entries }) => {
      const matched = entries.filter(({ identity }) => identity.status === "corroborated-sec-cik-to-consolidated-rssd");
      const priced = matched.filter(({ quote }) => quote.status === "dated-market-archive-close");
      const periodPriced = priced.filter(({ identity }) => "samePeriodAccession" in identity && identity.samePeriodAccession);
      const ciks = (rows: typeof entries) => new Set(rows.flatMap(({ identity }) => "filing" in identity && identity.filing ? [identity.filing.cik] : [])).size;
      return { decisionAt, holdingsDate, equityRows: entries.length, identityDispositions: counts(entries.map(({ identity }) => identity.status)),
        quoteDispositions: counts(entries.map(({ quote }) => quote.status)), corroboratedDistinctIssuers: ciks(matched),
        corroboratedDistinctIssuersWithDatedMarketClose: ciks(priced),
        samePeriodCorroboratedDistinctIssuersWithDatedMarketClose: ciks(periodPriced) };
    }) };
}

function counts(statuses: string[]) {
  return Object.fromEntries([...Map.groupBy(statuses, (status) => status)].map(([status, rows]) => [status, rows.length]));
}

const [rosterPath, regulatoryPath, earlySec, lateSec, output, ...markets] = process.argv.slice(2);
if (!rosterPath || !regulatoryPath || !earlySec || !lateSec || !output || !markets.length || existsSync(output)) {
  throw new Error("Use valuation-research-bank-identities.ts ROSTER_RECEIPT REGULATORY_RECEIPT EARLY_SEC_DIR LATE_SEC_DIR NEW_RECEIPT MARKET_DIRS...");
}
const result = await recover(rosterPath, regulatoryPath, earlySec, lateSec, markets);
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
