import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { evaluateValuationSnapshot, scenarioIrrLabel, scenarioPresetAssumptions } from "../src/lib/finance.ts";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { captureEngine, sha256 } from "./valuation-research-engine-archive.ts";
import { heldQuotePage } from "./valuation-research-held-market.ts";
import { deriveFundamentalForecasts, isSplitBasisSignal, readDoltSplitCsv } from "./valuation-research-fundamentals.ts";
import { fileHash, normalizeCashYield } from "./valuation-research-pilot.ts";
import { datedResearchBusinessFacts, readSecFinancialFacts, readSecSubmissions,
  reconstructAtExactFiscalDates, secQuarterArchives } from "./valuation-research-sec.ts";
import { isDate } from "./valuation-research-time.ts";

type Roster = { accession: string; originalHoldings: number; form?: "N-CSR" | "N-CSRS" | "NPORT-P";
  rows: { row: number; name: string; asset: string; securityId?: string }[] };
type Audit = {
  formation: { date: string; closeAt: string }; rosterSha256: string; marketRevision: string; sourceSha256: Record<string, string>;
  rows: { row: number; disposition: string; ticker?: string | null; decisionClose?: number | null;
    filing?: { cik: string; sic: number; accession: string } | null }[];
};
type Registration = { formationAt: string; scheduledEntryAt: string; rosterSha256: string; decisionInputsSha256: string;
  formationSplitCsvSha256?: string; marketCapRangeUsdMillions?: { minimumInclusive: number; maximumExclusive?: number } };
type Event = { act_symbol: string; ex_date: string; to_factor: string; for_factor: string };
const day = 86_400_000;
const minimumNotional = 1_000_000;
const controlGrowth = 3;
const json = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8"));
const lines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const pretty = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

function loadSplitCoverage(directory: string, revision: string, tickers: ReadonlySet<string>, from: string, to: string) {
  const queried = new Set<string>();
  const events = new Map<string, Event[]>();
  const sources: Record<string, string> = {};
  for (const file of readdirSync(directory).filter((name) => /^splits-\d{2}\.json$/.test(name)).sort()) {
    const bytes = readFileSync(join(directory, file));
    const data = json<{ query_execution_status: string; sql_query: string; rows: Event[] }>(bytes);
    const symbols = data.sql_query.match(/act_symbol IN \(("[A-Z0-9.-]+"(?:,"[A-Z0-9.-]+")*)\)/)?.[1];
    const query = `SELECT act_symbol,ex_date,to_factor,for_factor FROM split AS OF '${revision}' WHERE act_symbol IN (${symbols}) AND ex_date>'${from}' AND ex_date<='${to}' ORDER BY act_symbol,ex_date LIMIT 500`;
    const covered = new Set(symbols ? JSON.parse(`[${symbols}]`) as string[] : []);
    if (!covered.size || data.query_execution_status !== "Success" || data.sql_query !== query ||
        !Array.isArray(data.rows) || data.rows.length >= 500 ||
        [...covered].some((ticker) => queried.has(ticker) || !tickers.has(ticker))) {
      throw new Error(`Invalid formation split coverage in ${file}.`);
    }
    for (const ticker of covered) queried.add(ticker);
    for (const event of data.rows) {
      const { act_symbol, ex_date, to_factor, for_factor } = event;
      const prior = events.get(act_symbol) ?? [];
      if (!covered.has(act_symbol) || !isDate(ex_date) || ex_date <= from || ex_date > to ||
          !Number.isFinite(Number(to_factor)) || !Number.isFinite(Number(for_factor)) ||
          Number(to_factor) <= 0 || Number(for_factor) <= 0 || prior.some((item) => item.ex_date === ex_date)) {
        throw new Error(`Invalid formation split record in ${file}.`);
      }
      events.set(act_symbol, [...prior, event]);
    }
    sources[file] = sha256(bytes);
  }
  if (queried.size !== tickers.size) throw new Error("Formation split queries do not cover all matched symbols.");
  return { events, sources };
}

async function freeze(cohort: string, auditPath: string, inputs: string, sharedFacts: string, output: string) {
  const registrationBytes = readFileSync(join(cohort, "registration.json"));
  const rosterBytes = readFileSync(join(cohort, "roster.json"));
  const auditBytes = readFileSync(auditPath);
  const registration = json<Registration>(registrationBytes);
  const roster = json<Roster>(rosterBytes);
  const audit = json<Audit>(auditBytes);
  const capRange = registration.marketCapRangeUsdMillions;
  if (registration.rosterSha256 !== sha256(rosterBytes) || registration.decisionInputsSha256 !== sha256(auditBytes) ||
      audit.rosterSha256 !== registration.rosterSha256 || audit.formation.closeAt !== registration.formationAt ||
      !isDate(audit.formation.date) || !Number.isFinite(Date.parse(registration.formationAt)) ||
      !(Date.parse(registration.scheduledEntryAt) > Date.parse(registration.formationAt)) || !roster.rows.length ||
      audit.rows.length !== roster.originalHoldings || roster.rows.length !== audit.rows.length) {
    throw new Error("The audit and roster do not match the frozen formation registration.");
  }
  if (capRange && (!Number.isFinite(capRange.minimumInclusive) || capRange.minimumInclusive < 0 ||
      (capRange.maximumExclusive !== undefined && (!Number.isFinite(capRange.maximumExclusive) ||
        capRange.maximumExclusive <= capRange.minimumInclusive)))) throw new Error("Invalid formation capitalization range.");
  const to = audit.formation.date;
  const lookback = new Date(to);
  lookback.setUTCFullYear(lookback.getUTCFullYear() - 1);
  const from = lookback.toISOString().slice(0, 10);
  const selected = audit.rows.filter((row) => row.disposition === "quote-and-dated-filing-candidate");
  if (selected.some(({ ticker, filing }) => !ticker || !filing)) throw new Error("A matched audit row is missing quote or issuer evidence.");
  const tickers = new Set(selected.map(({ ticker }) => ticker!));
  const issuers = new Set(selected.map(({ filing }) => filing!.cik));
  const splitDirectory = join(inputs, "formation-splits");
  const splits = registration.formationSplitCsvSha256 ? (() => {
    const file = "split-vintage.csv";
    const bytes = readFileSync(join(splitDirectory, file));
    const digest = sha256(bytes);
    if (digest !== registration.formationSplitCsvSha256) throw new Error("Formation split CSV changed.");
    const rows = readDoltSplitCsv(bytes);
    if (!rows.some(({ ex_date }) => ex_date >= to)) throw new Error("Formation split CSV ends before the decision date.");
    return { events: Map.groupBy(rows.filter((row) => tickers.has(row.act_symbol) && row.ex_date > from &&
      row.ex_date <= to && isSplitBasisSignal(row)), ({ act_symbol }) => act_symbol), sources: { [file]: digest } };
  })() : loadSplitCoverage(splitDirectory, audit.marketRevision, tickers, from, to);
  const quotes = new Map<string, { close: string; volume: string }>();
  for (const [file, sha] of Object.entries(audit.sourceSha256)) {
    const targeted = heldQuotePage.test(file);
    if (!targeted && !file.startsWith(to + "-dolt-")) continue;
    const bytes = readFileSync(join(inputs, targeted ? "targeted-market" : "market", file));
    if (sha256(bytes) !== sha) throw new Error(`Formation quote source changed: ${file}.`);
    for (const row of json<{ rows: { act_symbol: string; date: string; close: string; volume: string }[] }>(bytes).rows) {
      if ((!targeted || row.date === to) && tickers.has(row.act_symbol)) quotes.set(row.act_symbol, row);
    }
  }
  const archives = secQuarterArchives(join(inputs, "sec"), to, 12);
  const sourceSha256 = Object.fromEntries(await Promise.all(archives.map(async (path) => [basename(path), await fileHash(path)])));
  for (const [name, hash] of Object.entries(sourceSha256)) {
    if (audit.sourceSha256[name] && audit.sourceSha256[name] !== hash) throw new Error(`SEC audit archive changed: ${name}.`);
  }
  const filings = await readSecSubmissions(archives, audit.formation, true);
  const eligibleFilings = new Map([...filings].filter(([, filing]) => issuers.has(filing.cik)));
  const issuerFilings = Map.groupBy(eligibleFilings.values(), ({ cik }) => cik);
  const facts = await readSecFinancialFacts(archives, eligibleFilings, issuers, "2010-01-01");
  const classCount = Map.groupBy(audit.rows.filter(({ filing }) => filing !== null && filing !== undefined), ({ filing }) => filing!.cik);
  const evidence: unknown[] = [];
  const sourceFacts: Record<string, string> = {};
  const rows = audit.rows.map((item, index) => {
    const position = roster.rows[index];
    if (position.row !== item.row) throw new Error("The decision inputs reordered the registered holdings.");
    const securityId = position.securityId ?? `${roster.form ?? "NQ"}:${roster.accession}:${position.row}`;
    const { ticker, filing, decisionClose: price } = item;
    const row = {
      securityId, name: position.name, rosterRow: position.row, issuerId: filing?.cik ?? null, ticker: ticker ?? null,
      decisionPrice: price ?? null, decisionAt: registration.formationAt, scheduledEntryAt: registration.scheduledEntryAt,
      datedSic: filing?.sic ?? null, latestFilingAccession: filing?.accession ?? null,
      normalizedCashYield: null as ReturnType<typeof normalizeCashYield>,
    };
    const withhold = (reason: string, route: string | null = null, issue: string | null = null) =>
      ({ ...row, route, lens: null, reason, issue, forecast: null });
    if (item.disposition !== "quote-and-dated-filing-candidate" || !ticker || !filing || !price) return withhold(item.disposition);
    const quote = quotes.get(ticker);
    if (!quote || Number(quote.close) !== price) throw new Error(`The audit's dated price changed for ${ticker}.`);
    if (!(Number(quote.volume) * price >= minimumNotional)) return withhold("below-liquidity-floor");
    const header = filings.get(filing.accession);
    if (header?.incorporationCountry !== "US" || !/^10-[KQ]/.test(header.form)) return withhold("foreign-or-unresolved-domicile");
    if (classCount.get(filing.cik)?.length !== 1) return withhold("unreconciled-share-class");
    const name = `CIK${filing.cik}.json.gz`;
    const local = join(inputs, "company-facts", name);
    const factPath = existsSync(local) ? local : join(sharedFacts, name);
    if (!existsSync(factPath)) return withhold("missing-exact-period-source");
    sourceFacts[name] = sha256(readFileSync(factPath));
    const { financials: filed, reason } = reconstructAtExactFiscalDates(factPath, filing.cik, issuerFilings.get(filing.cik) ?? [],
      audit.formation, facts.get(filing.cik) ?? []);
    if (!filed) return withhold(reason);
    const businessFacts = datedResearchBusinessFacts(filed);
    const classification = classifyDatedValuationBusiness({ sector: "", sic: filed.latest.sic, businessFacts });
    const route = classification.route;
    const latest = filed.annuals.at(-1);
    if (!route) return withhold(classification.kind);
    if (route !== "operating") return withhold("outside-initial-operating-scope", route);
    if (filed.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length < 3 || !latest?.periodEndDate) {
      return withhold("insufficient-comparable-financials", route);
    }
    if (Date.parse(filed.latest.periodEnd) - Date.parse(latest.periodEndDate) > 125 * day ||
        latest.periodEndDate < from || filed.latest.periodEnd !== latest.periodEndDate) {
      return withhold("missing-aligned-latest-report", route);
    }
    const units = filed.balanceEvidence.commonShares;
    if (!units || units.value <= 0 || !Number.isFinite(units.value)) return withhold("missing-listed-share-cross-check", route);
    const unitsPeriod = units.end ?? units.monthEnd;
    if ((splits.events.get(ticker) ?? []).some(({ ex_date }) => ex_date > latest.periodEndDate! || ex_date > unitsPeriod)) {
      return withhold("unreconciled-formation-split", route);
    }
    const marketCap = price * units.value / 1e6;
    if (capRange && (marketCap < capRange.minimumInclusive ||
        (capRange.maximumExclusive !== undefined && marketCap >= capRange.maximumExclusive))) {
      return withhold("outside-registered-capitalization-range", route);
    }
    const snapshot = {
      ticker, cik: filing.cik, sector: "", sic: filed.latest.sic, price, priceAsOf: audit.formation.date, businessFacts,
      marketCap, cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0,
      annuals: filed.annuals, lastFiling: { date: filed.latest.filed, periodEnd: filed.latest.periodEnd },
    };
    row.normalizedCashYield = normalizeCashYield(snapshot.annuals, price, latest.dilutedShares, controlGrowth);
    row.datedSic = filed.latest.sic;
    row.latestFilingAccession = filed.latest.accession;
    evidence.push({ securityId, latest: { ...filed.latest, archive: basename(filed.latest.archive) }, businessFacts,
      annuals: filed.annuals, marketCapShares: units, quote: { date: audit.formation.date, ticker, price, volume: Number(quote.volume) } });
    const evaluated = evaluateValuationSnapshot(snapshot, Date.parse(audit.formation.closeAt), "dated");
    const assumptions = scenarioPresetAssumptions(evaluated.defaults.defaultLens, evaluated.defaults, "base");
    const { projection, valuation, issue } = evaluated.base;
    if (!projection || !valuation) return withhold(evaluated.withholding ?? "insufficient-valuation-inputs", route, issue ?? null);
    const operating = assumptions.lens === "fcf" || assumptions.lens === "ebit";
    const five = projection.annualForecasts?.find(({ year }) => year === 5);
    if (operating && (!five || five.afterTaxInterest === null || !(five.dilutedShares > 0))) {
      return withhold("missing-operating-forecast-path", route);
    }
    return { ...row, route, lens: assumptions.lens, assumptions, earningsFallback: evaluated.earningsFallback, reason: null,
      issue: issue ?? null, forecast: {
        fairValue: valuation.fairValue, fairValueUpsidePct: valuation.upsidePct, irrPct: projection.irrPct,
        shareholderIrrPct: operating ? projection.shareholderIrrPct ?? null : projection.irrPct,
        productReturnField: "irrPct", productReturnBasis: scenarioIrrLabel(assumptions.lens),
        year5Revenue: operating && five ? five.revenueBase : null,
        year5OperatingCashFlowPerShare: operating && five && five.afterTaxInterest !== null
          ? (five.recurringCashFlow - five.afterTaxInterest) / five.dilutedShares : null,
      } };
  });
  const engine = captureEngine("src", ["lib/finance.ts"]);
  const decisions = lines(rows);
  const source = lines(evidence);
  const forecastPolicy = {
    schemaVersion: 2, formationLedgerSha256: sha256(decisions), horizonsYears: [1, 3, 5],
    normalizedMatureGrowthPct: controlGrowth, minimumNotionalUsd: minimumNotional, splitCoverageFromExclusive: from,
    purpose: `Descriptive forecasts for the explored ${to.slice(0, 4)} Q${Math.ceil(Number(to.slice(5, 7)) / 3)} filing-based development cohort.`,
  };
  const manifest = {
    schemaVersion: 2, mode: "development-fundamental-forecast-freeze", decisionAt: registration.formationAt,
    scheduledEntryAt: registration.scheduledEntryAt, runtime: process.version, originalHoldings: roster.originalHoldings,
    registrationSha256: sha256(registrationBytes), rosterSha256: sha256(rosterBytes), auditSha256: sha256(auditBytes),
    engine: { sha256: sha256(engine.bytes), files: engine.files },
    sources: { ...audit.sourceSha256, ...sourceSha256, ...splits.sources, ...sourceFacts },
    evidenceSha256: sha256(source), artifacts: { "decisions.jsonl": sha256(decisions), "fundamental-policy.json": sha256(pretty(forecastPolicy)) },
    coverage: {
      quoteAndFilingCandidates: selected.length, operatingSnapshots: evidence.length,
      valuations: rows.filter(({ forecast }) => forecast !== null).length,
      dispositions: Object.fromEntries([...Map.groupBy(rows, ({ reason }) => reason ?? "valued")].map(([key, items]) => [key, items.length])),
    },
  };
  mkdirSync(output);
  for (const [name, bytes] of Object.entries({
    "decisions.jsonl": decisions, "evidence.jsonl": source, "manifest.json": pretty(manifest), "fundamental-policy.json": pretty(forecastPolicy),
    "engine.json.gz": engine.bytes,
  })) writeFileSync(join(output, name), bytes, { flag: "wx" });
  const forecasts = deriveFundamentalForecasts(output, join(output, "evidence.jsonl"), join(output, "fundamental-policy.json"));
  writeFileSync(join(output, "fundamental-forecasts.json"), pretty(forecasts), { flag: "wx" });
  console.log(JSON.stringify({ ...manifest.coverage, studied: forecasts.rows.filter(({ anchor }) => anchor !== null).length }));
}

if (import.meta.main) {
  const [cohort, audit, inputs, sharedFacts, output] = process.argv.slice(2);
  if (!cohort || !audit || !inputs || !sharedFacts || !output || process.argv.length !== 7) {
    throw new Error("Usage: valuation-research-ivv-2014-freeze.ts COHORT_DIRECTORY INPUT_AUDIT INPUT_DIRECTORY SHARED_COMPANY_FACTS OUTPUT_DIRECTORY");
  }
  await freeze(cohort, audit, inputs, sharedFacts, output);
}
