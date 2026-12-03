import assert from "node:assert/strict";
import { existsSync, linkSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseOriginalFilings, expectedFundamentalPeriodEnd, type OriginalFiling, type Horizon } from "./valuation-research-actuals.ts";
import { exactStatement, extractPrimaryStatements, type CompanyFacts, type PrimaryStatement } from "./valuation-research-bank-statements.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { filingAvailableAt, type ExchangeSession } from "./valuation-research-time.ts";
import { exchangeDate } from "../src/lib/market-price.ts";

type ObjectRef = { sha256: string; bytes: number };
type IdentityReceipt = { fund: string; detail: ObjectRef; secSources: Record<string, { sha256: string }> };
type IdentityFormation = { decisionAt: string; holdingsDate: string; entries: { key: string | number; name: string; identity: {
  status: string; rssd?: string; filing?: { cik: string }; samePeriodAccession?: string | null };
  quote: { status: string; ticker?: string; decisionClose?: number } }[] };
type Registration = { observedThrough: string; requirePeriod: "exact"; horizons: Horizon[]; formationReceiptSha256: string };
type Candidate = { key: string | number; cik: string; rssd: string; issuer: string; ticker: string; decisionClose: number; accession: string };
type FormationAsset = ReturnType<typeof financials>;
type Freeze = { identityReceiptSha256: string; detail: ObjectRef; sources: Record<string, Record<string, string>> };
type FrozenRow = Candidate & { filing: OriginalFiling | null; evidence: FormationAsset | null };
type FrozenFormation = { decisionAt: string; period: string; rows: FrozenRow[] };

const archive = ".valuation-backtest/snapshots/objects";
const week = 7 * 86_400_000;
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const receiptSources = new Map<string, Record<string, string>>();

function object({ sha256: digest, bytes: size }: ObjectRef) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(archive, digest));
  assert.equal(bytes.length, size);
  assert.equal(sha256(bytes), digest);
  return bytes;
}

function preserve(value: unknown) {
  const bytes = gzipSync(JSON.stringify(value) + "\n");
  const digest = sha256(bytes);
  const path = join(archive, digest);
  if (existsSync(path)) object({ sha256: digest, bytes: bytes.length });
  else writeFileSync(path, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}

function recordedFile(path: string) {
  const bytes = readFileSync(path);
  const digest = sha256(bytes);
  const stored = join(archive, digest);
  if (!existsSync(stored)) linkSync(path, stored);
  return { bytes, digest };
}

function company(directory: string, issuer: string) {
  assert.match(issuer, /^\d{10}$/);
  const path = join(directory, issuer);
  const originals = ["facts.json.gz", "submissions.json.gz", ...readdirSync(path).filter((file) =>
    new RegExp(`^CIK${issuer}-submissions-\\d+\\.json\\.gz$`).test(file)).sort()];
  const hashes: Record<string, string> = {};
  const contents = originals.map((name) => {
    const { bytes, digest } = recordedFile(join(path, name));
    hashes[name] = digest;
    return { name, bytes: gunzipSync(bytes) };
  });
  receiptSources.set(issuer, hashes);
  const [data, ...catalogs] = contents;
  const filings = parseOriginalFilings(issuer, catalogs.map(({ name, bytes }) => ({
    name: name === "submissions.json.gz" ? `CIK${issuer}.json` : name.replace(/\.gz$/, ""), bytes,
  })));
  return { facts: parse<CompanyFacts>(data.bytes), filings };
}

function readSources(directory: string, issuers: Iterable<string>) {
  return new Map([...new Set(issuers)].sort().map((issuer) => [issuer, company(directory, issuer)]));
}

function original(filings: OriginalFiling[], period: string, form: OriginalFiling["form"]) {
  return filings.filter((filing) => filing.periodEnd === period && filing.form === form)
    .sort((a, b) => a.filed.localeCompare(b.filed) || Date.parse(a.acceptedAt) - Date.parse(b.acceptedAt) ||
      a.accession.localeCompare(b.accession))[0];
}

function originalAnnual(filings: OriginalFiling[], filing: OriginalFiling) {
  if (filing.form === "10-K") return undefined;
  const fiscalEnd = filings.filter((row) => row.form === "10-K" && row.periodEnd < filing.periodEnd &&
    Date.parse(row.acceptedAt) < Date.parse(filing.acceptedAt)).map(({ periodEnd }) => periodEnd).sort().at(-1);
  if (!fiscalEnd || Date.parse(filing.periodEnd) - Date.parse(fiscalEnd) > 310 * 86_400_000) return undefined;
  return original(filings.filter((row) => Date.parse(row.acceptedAt) < Date.parse(filing.acceptedAt)), fiscalEnd, "10-K");
}

function dayAfter(end: string) {
  return new Date(Date.parse(end) + 86_400_000).toISOString().slice(0, 10);
}

function priorYear(period: string) {
  const end = new Date(period);
  const month = end.getUTCMonth();
  end.setUTCFullYear(end.getUTCFullYear() - 1);
  if (end.getUTCMonth() !== month) end.setUTCDate(0);
  return end.toISOString().slice(0, 10);
}

function fiscalWindow(period: string, fullYear: boolean, annual?: OriginalFiling) {
  const preceding = fullYear ? priorYear(period) : annual?.periodEnd;
  if (!preceding) return null;
  const month = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  const quarters = (month(period) - month(preceding)) / 3;
  if (fullYear ? quarters !== 4 : ![1, 2, 3].includes(quarters)) return null;
  return { end: period, start: dayAfter(preceding), quarters, comparativeEnd: priorYear(period), comparativeStart: dayAfter(priorYear(preceding)) };
}

function financials(cik: string, group: ReturnType<typeof company>, filing: OriginalFiling, annual: OriginalFiling | undefined,
  primary: ReadonlyMap<string, PrimaryStatement>) {
  const period = filing.periodEnd;
  const window = fiscalWindow(period, filing.form === "10-K", annual);
  if (!window) return null;
  const current = exactStatement(cik, filing.accession, window, group.facts, primary.get(filing.accession));
  const annualResult = annual ? exactStatement(cik, annual.accession, fiscalWindow(annual.periodEnd, true)!, group.facts, primary.get(annual.accession)) : null;
  const currentIncome = current.commonEarnings;
  const comparative = current.priorYearComparativeEarnings;
  const annualIncome = annualResult?.commonEarnings;
  const ttmCommonEarnings = window.quarters === 4 ? currentIncome?.value ?? null :
    currentIncome && comparative && annualIncome ? annualIncome.value + currentIncome.value - comparative.value : null;
  return { ...current, fiscalWindow: window, ttmCommonEarnings,
    precedingAnnual: annual && annualResult ? { filing: annual, commonEarnings: annualResult.commonEarnings } : null };
}

function candidatePopulation(identity: IdentityFormation[]) {
  return identity.map(({ decisionAt, holdingsDate, entries }) => {
    const candidates = entries.flatMap(({ key, name, identity, quote }): Candidate[] => {
      if (identity.status !== "corroborated-sec-cik-to-consolidated-rssd" || !identity.samePeriodAccession || !identity.filing ||
          quote.status !== "dated-market-archive-close" || !quote.ticker || !quote.decisionClose || !identity.rssd) return [];
      return [{ key, cik: identity.filing.cik, rssd: identity.rssd, issuer: name, ticker: quote.ticker,
        decisionClose: quote.decisionClose, accession: identity.samePeriodAccession }];
    });
    assert.equal(new Set(candidates.map(({ cik }) => cik)).size, candidates.length, "Expected one observed common class per CIK in the bank cohort.");
    return { decisionAt, period: holdingsDate, candidates };
  });
}

const admission = (filing: OriginalFiling, decision: ExchangeSession) => filingAvailableAt({ ...filing,
  publishedAt: filing.filed > exchangeDate(Date.parse(filing.acceptedAt)) ? filing.filed : undefined }, decision);

function bulkPaths(pins: IdentityReceipt["secSources"], directories: string[], years: Set<string>) {
  const paths = new Map<string, string>();
  for (const directory of directories) {
    for (const file of readdirSync(directory).filter((name) => /^\d{4}q[1-4]\.zip$/.test(name)).sort()) {
      if (!years.has(file.slice(0, 4)) || paths.has(file)) continue;
      const path = join(directory, file);
      const { digest } = recordedFile(path);
      if (pins[file]) assert.equal(digest, pins[file].sha256, `Source differs from the formation identity archive: ${file}`);
      paths.set(file, path);
    }
  }
  return paths;
}

const counts = (rows: Array<FormationAsset | null>) => ({ commonEquity: rows.filter((row) => row?.commonBook && row.commonBook.value > 0).length,
  exactCommonShares: rows.filter((row) => !!row?.commonShares).length,
  yearToDateCommonEarnings: rows.filter((row) => row?.commonEarnings != null).length,
  trailingCommonEarnings: rows.filter((row) => row?.ttmCommonEarnings != null).length,
  trailingEarningsAndBook: rows.filter((row) => row?.commonBook && row.commonBook.value > 0 && row.ttmCommonEarnings != null).length,
  trailingEarningsBookAndShares: rows.filter((row) => jointlyObserved(row)).length,
  cashCommonDividends: rows.filter((row) => !!row?.distributions.dividends).length,
  disclosedCommonRepurchases: rows.filter((row) => !!row?.distributions.repurchases).length,
  statedCreditProvision: rows.filter((row) => !!row?.credit.provision).length,
  chargedOffAndRecovered: rows.filter((row) => row?.credit.chargeOffs && row.credit.recoveries).length,
  identifiedIntangibles: rows.filter((row) => row?.tangibleInputs.goodwill && row.tangibleInputs.otherIntangibles).length });

const jointlyObserved = (row: FormationAsset | null) => !!row?.commonBook && row.commonBook.value > 0 &&
  !!row.commonShares && row.ttmCommonEarnings != null;

async function freeze(identityBytes: Buffer, directories: string[], companyDir: string) {
  const identity = parse<IdentityReceipt>(identityBytes);
  assert.equal(identity.fund, "KRE");
  const cohorts = candidatePopulation(parse<IdentityFormation[]>(gunzipSync(object(identity.detail))));
  const source = readSources(companyDir, cohorts.flatMap(({ candidates }) => candidates.map(({ cik }) => cik)));
  const plans = cohorts.map(({ decisionAt, period, candidates }) => {
    const session = { closeAt: decisionAt, date: decisionAt.slice(0, 10) };
    return { decisionAt, period, rows: candidates.map((candidate) => {
      const company = source.get(candidate.cik)!;
      const filings = company.filings.filter((filing) => filing.periodEnd <= period && admission(filing, session));
      const filing = filings.find(({ accession, periodEnd }) => accession === candidate.accession && periodEnd === period) ?? null;
      return { candidate, filing, annual: filing ? originalAnnual(filings, filing) : undefined };
    }) };
  });
  const filings = plans.flatMap(({ rows }) => rows.flatMap(({ filing, annual }) => [filing, annual]));
  const paths = bulkPaths(identity.secSources, directories, new Set(filings.flatMap((row) => row ? [row.filed.slice(0, 4)] : [])));
  const primary = await extractPrimaryStatements(paths, new Set(filings.flatMap((row) => row ? [row.accession] : [])));
  const frozen: FrozenFormation[] = plans.map(({ decisionAt, period, rows }) => ({ decisionAt, period,
    rows: rows.map(({ candidate, filing, annual }) => ({ ...candidate, filing,
      evidence: filing ? financials(candidate.cik, source.get(candidate.cik)!, filing, annual, primary) : null })) }));
  return { schemaVersion: 1, mode: "bank-formation-financial-statement-coverage", identityReceiptSha256: sha256(identityBytes),
    policy: "Use exact original filing and reporting period from the identity ledger. Admission precedes the formation close. Bank flows follow the issuer's fiscal year-to-date period. Interim trailing earnings use the current filing's same-period prior-year comparative and the prior original full year. This is availability evidence. Book shares are fiscal-date common shares with corporate-action comparability pending.",
    sources: Object.fromEntries(receiptSources), bulkSources: Object.fromEntries([...paths].map(([name, path]) => [name, sha256(readFileSync(path))])),
    detail: preserve(frozen), formations: frozen.map(({ decisionAt, period, rows }) => ({ decisionAt, period, eligibleIdentities: rows.length,
      exactFilingHeaders: rows.filter(({ filing }) => !!filing).length,
      supportingPrimaryStatements: rows.filter(({ evidence }) => evidence?.primaryStatementArchive).length,
      ...counts(rows.map(({ evidence }) => evidence)) })) };
}

async function observe(identityBytes: Buffer, directories: string[], companyDir: string, freezePath: string, registrationPath: string) {
  const identity = parse<IdentityReceipt>(identityBytes);
  const decision = readFileSync(freezePath);
  const frozen = parse<Freeze>(decision);
  const policyBytes = readFileSync(registrationPath);
  const policy = parse<Registration>(policyBytes);
  assert.equal(policy.requirePeriod, "exact");
  assert.equal(policy.formationReceiptSha256, sha256(decision));
  assert.equal(frozen.identityReceiptSha256, sha256(identityBytes));
  const cohorts = parse<FrozenFormation[]>(gunzipSync(object(frozen.detail)));
  const source = readSources(companyDir, cohorts.flatMap(({ rows }) => rows.map(({ cik }) => cik)));
  assert.deepEqual(Object.fromEntries(receiptSources), frozen.sources, "Use the pinned original SEC sources from the formation collection.");
  const plans = cohorts.flatMap(({ decisionAt, period, rows }) => policy.horizons.map((horizon) => {
    const targetPeriod = expectedFundamentalPeriodEnd(period, horizon);
    return { decisionAt, horizon, targetPeriod, cases: rows.map(({ cik, key, evidence, filing }) => {
      const company = source.get(cik)!;
      const eligible = company.filings.filter(({ acceptedAt, filed }) => Date.parse(acceptedAt) > Date.parse(decisionAt) &&
        Date.parse(acceptedAt) <= Date.parse(policy.observedThrough) && filed <= policy.observedThrough.slice(0, 10) &&
        Date.parse(filed) <= Date.parse(targetPeriod) + 26 * week);
      const target = filing ? original(eligible, targetPeriod, filing.form) : undefined;
      return { cik, key, formationEvidence: evidence, target, annual: target ? originalAnnual(eligible, target) : undefined };
    }) };
  }));
  const filings = plans.flatMap(({ cases }) => cases.flatMap(({ target, annual }) => [target, annual]));
  const paths = bulkPaths(identity.secSources, directories, new Set(filings.flatMap((row) => row ? [row.filed.slice(0, 4)] : [])));
  const primary = await extractPrimaryStatements(paths, new Set(filings.flatMap((row) => row ? [row.accession] : [])));
  const measured = plans.map(({ cases, ...row }) => ({ ...row, cases: cases.map(({ cik, key, formationEvidence, target, annual }) => ({ cik, key,
    formationComponentsPresent: jointlyObserved(formationEvidence), target: target ?? null,
    evidence: target ? financials(cik, source.get(cik)!, target, annual, primary) : null })) }));
  return { schemaVersion: 1, mode: "bank-original-outcome-availability", freezeSha256: sha256(decision), policySha256: sha256(policyBytes),
    policy: "Match the first original filing with exactly the forecast fiscal date, within 26 weeks of that date. Missing fields in the first report remain absent. Period-dollar and reported share coverage do not establish a split-aligned or scope-adjusted error series.",
    formationSourceReceiptSha256: sha256(identityBytes),
    bulkSources: Object.fromEntries([...paths].map(([name, path]) => [name, sha256(readFileSync(path))])), detail: preserve(measured),
    results: measured.map(({ cases, ...row }) => ({ ...row, identities: cases.length, observedOriginals: cases.filter(({ target }) => target).length,
      ...counts(cases.map(({ evidence }) => evidence)), pairedEarningsBookAndShares: cases.filter(({ formationComponentsPresent, evidence }) =>
        formationComponentsPresent && jointlyObserved(evidence)).length })) };
}

const [mode, identityPath, companyDir, output, ...args] = process.argv.slice(2);
if (!identityPath || !companyDir || !output || existsSync(output) || !["freeze", "observe"].includes(mode) ||
    (mode === "observe" && args.length < 2)) throw new Error("Use bank-fundamentals.ts freeze IDENTITY COMPANY_DIR NEW_RECEIPT BULK_DIRS... or observe IDENTITY COMPANY_DIR NEW_RECEIPT FROZEN_RECEIPT REGISTRATION BULK_DIRS...");
const identity = readFileSync(identityPath);
const result = mode === "freeze" ? await freeze(identity, args, companyDir) : await observe(identity, args.slice(2), companyDir, args[0], args[1]);
writeFileSync(output, JSON.stringify({ ...result, codeSha256: {
  ...Object.fromEntries(["bank-fundamentals", "bank-statements", "actuals", "sec", "time"].map((name) =>
    [name, sha256(readFileSync(new URL(`./valuation-research-${name}.ts`, import.meta.url)))])),
} }, null, 2) + "\n", { flag: "wx" });
