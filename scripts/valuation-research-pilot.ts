import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { evaluateValuationSnapshot, scenarioIrrLabel, scenarioPresetAssumptions, type AnnualFinancials } from "../src/lib/finance.ts";
import { selectTopFifth } from "./valuation-research-portfolio.ts";
import { readNportValuations, type Holding } from "./valuation-research-roster.ts";
import { datedResearchBusinessFacts, readSecFinancialFacts, readSecSubmissions, reconstructAtExactFiscalDates,
  secQuarterArchives, type SecSubmission } from "./valuation-research-sec.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

type MarketRow = {
  act_symbol: string; date: string; close: string; volume: string; security_name: string | null;
  listing_exchange: string | null; is_etf: string | null; is_test_issue: string | null;
};
type StockSplit = { act_symbol: string; ex_date: string; to_factor: string; for_factor: string };
type Registration = {
  decisionAt: string; scheduledEntryAt: string; forecastExitAt: string; portfolioExitAt: string;
  fund: { holdingsDate: string; holdingsSha256: string; holdingsSource: string; holdingsAcceptedAt: string };
  roster: { path: string; sha256: string; originalHoldings: number };
};
type Policy = {
  schemaVersion: number;
  secArchiveQuarterCount?: number;
  decisionQuote: { revision: string; date: string; minNotionalVolumeUsd: number };
  ranking: { standaloneMinimumIssuers: number };
  control: { cashYieldGrowthPct: number; flatTypicalReturnPct: number };
};

const researchRecord = resolve("research/valuation/pilots/spy-2020q2");
const nameEnding = /\b(CORP|CORPORATION|INC|CO|COMPANY|LTD|LIMITED|PLC|LLC|LP|NV|NA|THE)$/;
const classTitle = /\b(?:CLASS|CL)\s+[A-Z0-9]+\b/ig;
const marketTitle = /\b(common\s+(?:stock|shares)|ordinary\s+shares|new\s+common)\b.*$/i;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

export function issuerNameKey(value: string) {
  let name = value.toUpperCase().replace(/[\\/]\s*[A-Z]{2,3}\s*[\\/]?\s*$/, "")
    .replaceAll("&", " AND ").replace(classTitle, "").replace(/[^A-Z0-9]+/g, " ").trim().replace(/^THE\s+/, "");
  let old = "";
  while (old !== name) {
    old = name;
    name = name.replace(nameEnding, "").trim();
  }
  return name.replaceAll(" ", "");
}

export function filingIdentity(submissions: readonly SecSubmission[], decision: ExchangeSession) {
  const earliest = Date.parse(decision.date) - 470 * 86_400_000;
  const byName = new Map<string, Map<string, SecSubmission>>();
  for (const filing of submissions) {
    if (Date.parse(filing.periodEnd) < earliest) continue;
    const key = issuerNameKey(filing.name);
    if (!key) continue;
    const candidates = byName.get(key) ?? new Map<string, SecSubmission>();
    const existing = candidates.get(filing.cik);
    if (!existing || filing.periodEnd > existing.periodEnd ||
        (filing.periodEnd === existing.periodEnd && Date.parse(filing.acceptedAt ?? filing.filed) > Date.parse(existing.acceptedAt ?? existing.filed))) {
      candidates.set(filing.cik, filing);
    }
    byName.set(key, candidates);
  }
  return byName;
}

function indexMarketCloses(rows: readonly MarketRow[]) {
  const eligible = rows.filter(row => row.security_name !== null && row.is_etf !== "1" &&
    row.is_test_issue !== "1" && Number(row.close) > 0 && Number(row.volume) > 0);
  return Map.groupBy(eligible, row => issuerNameKey(row.security_name!.replace(marketTitle, "")));
}

function marketClose(holding: Holding, mark: number | undefined, byName: ReadonlyMap<string, MarketRow[]>, minimumNotional: number) {
  if (mark === undefined) return { quote: null, reason: "missing-level-one-usd-mark" } as const;
  const matches = byName.get(issuerNameKey(holding.name)) ?? [];
  const candidates = matches.filter(row => Math.abs(Number(row.close) - mark) <= 0.01000001);
  if (candidates.length !== 1) {
    return { quote: null, reason: candidates.length ? "ambiguous-quote" : "unreconciled-session-close" } as const;
  }
  const match = candidates[0];
  if (!(Number(match.close) * Number(match.volume) >= minimumNotional)) {
    return { quote: null, reason: "below-liquidity-floor" } as const;
  }
  return { quote: { ticker: match.act_symbol, price: Number(match.close), mark: Number(mark.toFixed(4)) }, reason: null };
}

export function normalizeCashYield(annuals: readonly AnnualFinancials[], price: number, shares: number, growth: number) {
  const fiscal = annuals.filter((row) => row.fiscalYear !== "TTM").slice(-3);
  const latest = annuals.at(-1);
  if (fiscal.length < 3 || !latest || price <= 0 || shares <= 0 || !Number.isFinite(growth)) return null;
  const margins = fiscal.map((year, index) => {
    if (year.revenue <= 0 || year.capex <= 0) return NaN;
    if (index > 0) {
      const gap = (Date.parse(year.periodEndDate ?? "") - Date.parse(fiscal[index - 1].periodEndDate ?? "")) / 86_400_000;
      if (!(gap >= 330 && gap <= 400)) return NaN;
    }
    return (year.operatingCashFlow - year.capex - year.sbc) / year.revenue;
  });
  if (!margins.every(Number.isFinite)) return null;
  const normalizedCashPerShare = margins.sort((a, b) => a - b)[1] * latest.revenue / shares;
  return {
    normalizedCashPerShare,
    cashFlowPerShare5: normalizedCashPerShare * (1 + growth / 100) ** 5,
    expectedReturnPct: 100 * normalizedCashPerShare / price * (1 + growth / 100) + growth,
  };
}

export async function fileHash(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
  return digest.digest("hex");
}

function marketRows<T>(path: string, revision: string) {
  const parsed = json<{ query_execution_status: string; sql_query: string; rows: T[] }>(path);
  if (parsed.query_execution_status !== "Success" || !parsed.sql_query.includes(`AS OF '${revision}'`) || !Array.isArray(parsed.rows)) {
    throw new Error(`Unpinned or unavailable decision market input ${path}`);
  }
  return parsed.rows;
}

const run = async (input: string, output: string, researchRecord: string) => {
  const registrationPath = join(researchRecord, "registration.json");
  const policyPath = join(researchRecord, "policy.json");
  const registration = json<Registration>(registrationPath);
  const policy = json<Policy>(policyPath);
  const decision = { date: registration.fund.holdingsDate, closeAt: registration.decisionAt };
  if (policy.decisionQuote.date !== decision.date) throw new Error("Market policy date differs from the registered decision.");
  const xmlPath = readdirSync(input).find((name) => name.startsWith(decision.date) && name.endsWith(".xml"));
  if (!xmlPath) throw new Error("The original holdings schedule is missing.");
  const xml = readFileSync(join(input, xmlPath));
  const rosterPath = join(researchRecord, registration.roster.path);
  const archivedRoster = readFileSync(rosterPath);
  if (hash(xml) !== registration.fund.holdingsSha256 || hash(archivedRoster) !== registration.roster.sha256) {
    throw new Error("Holdings or roster changed after registration.");
  }
  const { roster, levelOneUsdMarks: marks } = readNportValuations(xml.toString("utf8"));
  if (roster.period !== decision.date || roster.originalHoldings !== registration.roster.originalHoldings ||
      JSON.stringify(roster.rows) !== JSON.stringify((JSON.parse(archivedRoster.toString("utf8")) as { rows: Holding[] }).rows)) {
    throw new Error("Holdings no longer reproduce the registered roster.");
  }
  const archives = secQuarterArchives(join(input, "sec"), decision.date, policy.secArchiveQuarterCount ?? 18);
  const market = join(input, "market");
  const marketFiles = readdirSync(market).filter((file) => file.startsWith(`${decision.date}-dolt-`) && /-\d{2}\.json$/.test(file))
    .sort().map((file) => join(market, file));
  const pages = marketFiles.map((file) => marketRows<MarketRow>(file, policy.decisionQuote.revision));
  if (!pages.length || pages.at(-1)!.length >= 500 || pages.slice(0, -1).some((page) => page.length !== 500)) {
    throw new Error("Decision quote pagination is incomplete.");
  }
  const closes = pages.flat();
  if (closes.some(({ date }) => date !== decision.date) || new Set(closes.map(({ act_symbol }) => act_symbol)).size !== closes.length) {
    throw new Error("Decision quote input contains another session or duplicated symbols.");
  }
  const closesByName = indexMarketCloses(closes);
  const splitsPath = join(market, `${decision.date}-splits.json`);
  const splits = marketRows<StockSplit>(splitsPath, policy.decisionQuote.revision);
  if (splits.some(({ ex_date }) => ex_date > decision.date)) throw new Error("Decision split input contains future events.");

  const splitsByTicker = Map.groupBy(splits, row => row.act_symbol);

  const filings = await readSecSubmissions(archives, decision);
  const identity = filingIdentity([...filings.values()], decision);
  const rosterIdentities = roster.rows.map((holding) => {
    const issuerCandidates = [...(identity.get(issuerNameKey(holding.name))?.values() ?? [])];
    return { holding, issuerCandidates, issuer: issuerCandidates.length === 1 ? issuerCandidates[0] : null };
  });
  const issuerClasses = Map.groupBy(rosterIdentities.flatMap((item) => item.issuer ? [item] : []), (item) => item.issuer!.cik);
  const byIssuer = Map.groupBy(filings.values(), ({ cik }) => cik);
  const facts = await readSecFinancialFacts(archives, filings, new Set(issuerClasses.keys()));
  const sourceRows: Array<Record<string, unknown>> = [];
  const factFiles = new Set<string>();
  const rows = rosterIdentities.map(({ holding, issuer, issuerCandidates }) => {
    const marketEvidence = marketClose(holding, marks.get(holding.securityId), closesByName, policy.decisionQuote.minNotionalVolumeUsd);
    const row = {
      securityId: holding.securityId, name: holding.name, issuerId: issuer?.cik ?? null,
      ticker: marketEvidence.quote?.ticker ?? null, decisionPrice: marketEvidence.quote?.price ?? null,
      decisionAt: registration.decisionAt, scheduledEntryAt: registration.scheduledEntryAt,
      datedSic: issuer?.sic ?? null, latestFilingAccession: issuer?.accession ?? null,
      normalizedCashYield: null as ReturnType<typeof normalizeCashYield>,
      flatTypicalReturnPct: policy.control.flatTypicalReturnPct,
    };
    const withhold = (reason: string, route: string | null = null, issue?: string) =>
      ({ ...row, route, lens: null, reason, issue: issue ?? null, forecast: null });
    if (holding.disposition !== "candidate-equity") return withhold("non-equity-instrument");
    if (!issuer) return withhold(issuerCandidates.length ? "ambiguous-issuer" : "unresolved-issuer");
    const issuerFiles = byIssuer.get(issuer.cik) ?? [];
    if (!holding.isin?.startsWith("US") || !/^10-[KQ]/.test(issuer.form)) return withhold("foreign-security-or-filer");
    if ((issuerClasses.get(issuer.cik)?.length ?? 0) > 1) return withhold("unreconciled-share-class");
    const factPath = join(input, "company-facts", `CIK${issuer.cik}.json.gz`);
    if (!existsSync(factPath)) return withhold("missing-exact-period-source");
    factFiles.add(factPath);
    const { reason, financials: filed } = reconstructAtExactFiscalDates(factPath, issuer.cik, issuerFiles, decision, facts.get(issuer.cik) ?? []);
    if (!filed) return withhold(reason);
    const evidence = filed.balanceEvidence;
    const businessFacts = datedResearchBusinessFacts(filed);
    const classified = classifyDatedValuationBusiness({ sector: "", sic: filed.latest.sic, businessFacts });
    sourceRows.push({ securityId: holding.securityId, quote: marketEvidence.quote, identity: { ...issuer, archive: basename(issuer.archive) },
      latest: { ...filed.latest, archive: basename(filed.latest.archive) }, businessFacts, annuals: filed.annuals });
    if (!classified.route) return withhold(classified.kind);
    if (!marketEvidence.quote) return withhold(marketEvidence.reason, classified.route);
    const fiscal = filed.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM");
    const latest = filed.annuals.at(-1);
    if (fiscal.length < 3 || !latest?.periodEndDate) return withhold("insufficient-comparable-financials", classified.route);
    if (Date.parse(filed.latest.periodEnd) - Date.parse(latest.periodEndDate) > 125 * 86_400_000) {
      return withhold("missing-ttm-for-latest-report", classified.route);
    }
    const { ticker, price } = marketEvidence.quote;
    const periodEnd = latest.periodEndDate;
    if (splitsByTicker.get(ticker)?.some(split => split.ex_date > periodEnd)) return withhold("unreconciled-formation-split", classified.route);
    const commonShares = evidence.commonShares?.value;
    if (!(commonShares && commonShares > 0)) return withhold("missing-listed-share-cross-check", classified.route);
    const snapshot = {
      ticker, cik: issuer.cik, sector: "", price, priceAsOf: decision.date, sic: filed.latest.sic, businessFacts,
      marketCap: price * commonShares / 1e6, cashAndEquiv: latest.cashAndEquiv ?? 0, totalDebt: latest.totalDebt ?? 0,
      annuals: filed.annuals, lastFiling: { date: filed.latest.filed, periodEnd: filed.latest.periodEnd },
    };
    if (classified.route === "operating") row.normalizedCashYield = normalizeCashYield(
      snapshot.annuals, price, latest.dilutedShares, policy.control.cashYieldGrowthPct,
    );
    const evaluated = evaluateValuationSnapshot(snapshot, Date.parse(decision.closeAt), "dated");
    const { base, defaults } = evaluated;
    const assumptions = scenarioPresetAssumptions(defaults.defaultLens, defaults, "base");
    const assumed = { ...row, route: evaluated.route, lens: assumptions.lens, assumptions, earningsFallback: evaluated.earningsFallback };
    if (!base.valuation || !base.projection) return {
      ...assumed, reason: evaluated.withholding, issue: base.issue, forecast: null,
    };
    const { projection, valuation } = base;
    const shareholder = assumptions.lens === "pe" || assumptions.lens === "ffo" ? projection.irrPct : projection.shareholderIrrPct ?? null;
    return {
      ...assumed, reason: null, issue: null,
      forecast: {
        fairValue: valuation.fairValue, fairValueUpsidePct: valuation.upsidePct,
        irrPct: projection.irrPct, shareholderIrrPct: shareholder,
        productReturnField: "irrPct", productReturnBasis: scenarioIrrLabel(assumptions.lens),
        year5Revenue: assumptions.lens === "fcf" || assumptions.lens === "ebit" ? projection.yr5Rev : null,
        year5OperatingCashFlowPerShare: assumptions.lens === "fcf" || assumptions.lens === "ebit"
          ? (projection.yr5RecurringCashFlow - latest.revenue * (evaluated.basis.model?.interestMargin ?? 0) / 100) /
            evaluated.basis.dilutedShares : null,
      },
    };
  });

  const rank = (score: (row: (typeof rows)[number]) => number | null) => selectTopFifth(
    rows.flatMap((row) => row.issuerId ? [{ securityId: row.securityId, issuerId: row.issuerId, score: score(row) }] : []),
    policy.ranking.standaloneMinimumIssuers,
  );
  const fair = rank((row) => row.forecast?.fairValueUpsidePct ?? null);
  const shareholder = rank((row) => row.forecast?.shareholderIrrPct ?? null);
  const normalized = rank((row) => row.normalizedCashYield?.expectedReturnPct ?? null);
  const eligible = [...new Set([...fair.eligible, ...shareholder.eligible, ...normalized.eligible].map((row) => row.securityId))].sort();
  const portfolios = {
    "incumbent-fair-value-gap": fair,
    "incumbent-shareholder-return": shareholder,
    "normalized-cash-yield": normalized,
    "eligible-equal-weight": { eligible, intended: eligible.map((securityId) => ({ securityId, weight: 1 / eligible.length })) },
  };

  const jsonl = (items: readonly unknown[]) => items.map((item) => JSON.stringify(item)).join("\n") + "\n";
  const outputs = { "decisions.jsonl": jsonl(rows), "portfolios.json": JSON.stringify(portfolios, null, 2) + "\n" };
  const dataSources: Record<string, string> = {};
  for (const path of [...archives, ...marketFiles, splitsPath, ...factFiles]) dataSources[basename(path)] = await fileHash(path);
  const factsReceipts = join(input, "company-facts", "receipts.json");
  const sourceData = jsonl(sourceRows);
  const manifest = {
    schemaVersion: policy.schemaVersion, createdAt: new Date().toISOString(), decisionAt: registration.decisionAt,
    scheduledEntryAt: registration.scheduledEntryAt, originalHoldings: roster.originalHoldings,
    runtime: process.version, registrationSha256: await fileHash(registrationPath), policySha256: await fileHash(policyPath),
    companyFactsReceiptsSha256: await fileHash(factsReceipts),
    sources: dataSources,
    evidenceSha256: hash(sourceData),
    codeSha256: Object.fromEntries(await Promise.all([
      "scripts/valuation-research-pilot.ts", "scripts/valuation-research-sec.ts", "scripts/valuation-research-roster.ts",
      "scripts/valuation-research-portfolio.ts", "scripts/valuation-research-time.ts",
      "src/lib/finance.ts", "src/lib/market-price.ts", "src/lib/valuation-business.ts",
    ].map(async (path) => [path, await fileHash(path)]))),
    coverage: {
      matchedIssuers: issuerClasses.size, matchedSecurities: rows.filter((row) => row.issuerId).length,
      quoted: rows.filter((row) => row.decisionPrice !== null).length, routed: rows.filter((row) => row.route).length,
      valued: rows.filter((row) => row.forecast).length,
      dispositions: Object.fromEntries([...Map.groupBy(rows, (row) => row.reason ?? "valued")].map(([key, values]) => [key, values.length])),
    },
    artifacts: Object.fromEntries(Object.entries(outputs).map(([name, value]) => [name, hash(value)])),
  };
  mkdirSync(output);
  for (const [name, value] of Object.entries(outputs)) writeFileSync(join(output, name), value, { flag: "wx" });
  writeFileSync(join(output, "evidence.jsonl"), sourceData, { flag: "wx" });
  writeFileSync(join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ coverage: manifest.coverage, selections: Object.fromEntries(
    Object.entries(portfolios).map(([key, portfolio]) => [key, portfolio.intended.length]),
  ) }, null, 2));
};

if (import.meta.main) {
  const [input, output, registration = researchRecord] = process.argv.slice(2);
  if (!input || !output || process.argv.length > 5) {
    throw new Error("Provide the decision-only input directory, a new output directory, and optionally the cohort registration directory.");
  }
  await run(input, output, registration);
}
