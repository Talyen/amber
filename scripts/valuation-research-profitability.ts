import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { selectTopFifth } from "./valuation-research-portfolio.ts";
import { companyFactsAtDecision, readSecSubmissions, type SecSubmission } from "./valuation-research-sec.ts";
import { isDate } from "./valuation-research-time.ts";

const dayMs = 86_400_000;
const distance = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / dayMs;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const incomeTags = {
  revenue: ["RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet", "Revenues",
    "RevenueFromContractWithCustomerIncludingAssessedTax"],
  costOfSales: ["CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold", "CostOfServices"],
  sga: ["SellingGeneralAndAdministrativeExpense"],
  operatingCash: ["NetCashProvidedByUsedInOperatingActivities"],
  capex: ["PaymentsToAcquirePropertyPlantAndEquipment"],
  stockCompensation: ["ShareBasedCompensation"],
};
const balanceTags = {
  receivables: ["AccountsReceivableNetCurrent", "AccountsNotesAndOtherReceivablesNetCurrent"],
  inventory: ["InventoryNet"],
  prepaids: ["PrepaidExpenseCurrent"],
  accountsPayable: ["AccountsPayableCurrent"],
  accruedExpenses: ["AccruedLiabilitiesCurrent", "AccruedExpensesCurrent"],
  deferredCurrent: ["ContractWithCustomerLiabilityCurrent", "DeferredRevenueCurrent"],
  deferredNoncurrent: ["ContractWithCustomerLiabilityNoncurrent", "DeferredRevenueNoncurrent"],
};
const sellingTags = ["SellingAndMarketingExpense"];
const administrativeTags = ["GeneralAndAdministrativeExpense"];
const cashReceivableTags = ["IncreaseDecreaseInAccountsReceivable"];
const cashInventoryTags = ["IncreaseDecreaseInInventories"];
const cashPayablesAndAccruedTags = ["IncreaseDecreaseInAccountsPayableAndAccruedLiabilities"];
const cashPayablesTags = ["IncreaseDecreaseInAccountsPayable", "IncreaseDecreaseInAccountsPayableTrade"];
const cashAccruedTags = ["IncreaseDecreaseInAccruedLiabilities"];
export const publicProfitabilityTags = ["Assets",
  ...incomeTags.revenue, ...incomeTags.costOfSales, ...incomeTags.sga, ...incomeTags.operatingCash,
  ...sellingTags, ...administrativeTags, ...cashReceivableTags, ...cashInventoryTags,
  ...cashPayablesAndAccruedTags, ...cashPayablesTags, ...cashAccruedTags];

type Fact = { accn: string; start?: string; end: string; val: number };
type UsaFacts = Record<string, { units: { USD?: Fact[] } }>;
type ObservedFact = { tag: string; value: number; start?: string; end: string };
type Choice = { value: number; facts: ObservedFact[] };

export function filedProfitability(facts: UsaFacts, accession: string, periodEnd: string) {
  const candidates = (tag: string, matches: (fact: Fact) => boolean) =>
    (facts[tag]?.units.USD ?? []).filter((fact) =>
      fact.accn === accession && isDate(fact.end) && Number.isFinite(fact.val) && matches(fact));
  const unique = (tag: string, rows: Fact[]): ObservedFact | null => {
    if (!rows.length || rows.some((row) => row.val !== rows[0].val || row.start !== rows[0].start || row.end !== rows[0].end)) return null;
    const { val: value, start, end } = rows[0];
    return { tag, value, start, end };
  };
  const flow = (tags: readonly string[]): Choice | null => {
    for (const tag of tags) {
      const rows = candidates(tag, ({ start, end }) => !!start && isDate(start) && end === periodEnd &&
        distance(start, end) >= 330 && distance(start, end) <= 400);
      if (!rows.length) continue;
      const record = unique(tag, rows);
      return record ? { value: record.value, facts: [record] } : null;
    }
    return null;
  };
  const addFlows = (left: Choice | null, right: Choice | null): Choice | null =>
    left && right && left.facts[0].start === right.facts[0].start
      ? { value: left.value + right.value, facts: [...left.facts, ...right.facts] } : null;
  const instant = (tag: string, end: string) => candidates(tag, (row) => row.start === undefined && row.end === end);
  const priorDates = [...new Set(candidates("Assets", ({ start, end }) =>
    start === undefined && distance(end, periodEnd) >= 330 && distance(end, periodEnd) <= 400).map(({ end }) => end))];
  const prior = priorDates.length === 1 ? priorDates[0] : null;
  const opening = prior === null ? null : unique("Assets", instant("Assets", prior));
  const change = (tags: readonly string[]): Choice | null => {
    if (prior === null) return null;
    for (const tag of tags) {
      const before = instant(tag, prior);
      const after = instant(tag, periodEnd);
      if (!before.length || !after.length) continue;
      const opening = unique(tag, before);
      const closing = unique(tag, after);
      return opening && closing ? { value: closing.value - opening.value, facts: [opening, closing] } : null;
    }
    return null;
  };
  const revenue = flow(incomeTags.revenue);
  const costOfSales = flow(incomeTags.costOfSales);
  const combinedSga = flow(incomeTags.sga);
  const selling = combinedSga ? null : flow(sellingTags);
  const administrative = combinedSga ? null : flow(administrativeTags);
  const sga = combinedSga ?? addFlows(selling, administrative);
  const receivables = change(balanceTags.receivables);
  const inventory = change(balanceTags.inventory);
  const prepaids = change(balanceTags.prepaids);
  const accountsPayable = change(balanceTags.accountsPayable);
  const accruedExpenses = change(balanceTags.accruedExpenses);
  const deferred = change(["ContractWithCustomerLiability", "DeferredRevenue"]);
  const deferredCurrent = deferred ? null : change(balanceTags.deferredCurrent);
  const deferredNoncurrent = deferred ? null : change(balanceTags.deferredNoncurrent);
  const deferredRevenue = deferred ?? (deferredCurrent && deferredNoncurrent ? {
    value: deferredCurrent.value + deferredNoncurrent.value, facts: [...deferredCurrent.facts, ...deferredNoncurrent.facts],
  } : null);
  const candidateInputs = { revenue, costOfSales, sga, receivables, inventory, prepaids, accountsPayable, accruedExpenses, deferredRevenue };
  const operatingCash = flow(incomeTags.operatingCash);
  const capex = flow(incomeTags.capex);
  const stockCompensation = flow(incomeTags.stockCompensation);
  const assets = opening && opening.value > 0 ? opening.value : null;
  const aligned = (...choices: Choice[]) => !!prior && distance(prior, choices[0].facts[0].start!) === 1 &&
    choices.every(({ facts }) => facts[0].start === choices[0].facts[0].start);
  const operatingProfit = revenue && costOfSales && sga && aligned(revenue, costOfSales, sga)
    ? revenue.value - costOfSales.value - sga.value : null;
  const candidate = assets && operatingProfit !== null && receivables && inventory && prepaids &&
    accountsPayable && accruedExpenses && deferredRevenue ?
    (operatingProfit - receivables.value - inventory.value - prepaids.value +
     accountsPayable.value + accruedExpenses.value + deferredRevenue.value) / assets : null;
  const cashReceivables = flow(cashReceivableTags);
  const cashInventory = flow(cashInventoryTags);
  const cashPayablesAndAccrued = flow(cashPayablesAndAccruedTags) ?? addFlows(flow(cashPayablesTags), flow(cashAccruedTags));
  const cashStatementInputs = { cashReceivables, cashInventory, cashPayablesAndAccrued };
  const cashStatementCandidate = assets && operatingProfit !== null && revenue && cashReceivables && cashInventory &&
    cashPayablesAndAccrued && aligned(revenue, cashReceivables, cashInventory, cashPayablesAndAccrued)
    ? (operatingProfit - cashReceivables.value - cashInventory.value + cashPayablesAndAccrued.value) / assets : null;
  const operatingCashProxy = operatingCash && assets && aligned(operatingCash) ? operatingCash.value / assets : null;
  const ownerCashProxy = operatingCash && capex && stockCompensation && assets && aligned(operatingCash, capex, stockCompensation) ?
    (operatingCash.value - capex.value - stockCompensation.value) / assets : null;
  return { candidate, cashStatementCandidate, operatingCashProxy, ownerCashProxy, opening, candidateInputs, cashStatementInputs,
    comparisonInputs: { operatingCash, capex, stockCompensation },
    missing: [...(!assets ? ["openingAssets"] : []), ...Object.entries(candidateInputs).filter(([, value]) => !value).map(([key]) => key),
      ...(revenue && costOfSales && sga && operatingProfit === null ? ["annualContextAlignment"] : [])] };
}

type Row = { securityId: string; issuerId: string | null; ticker: string | null; route: string | null; decisionAt: string;
  forecast: null | { fairValueUpsidePct?: number } };
type RankRow = { securityId: string; issuerId: string; gap: number; candidate: number | null; cashStatementCandidate: number | null;
  operatingCashProxy: number | null; ownerCashProxy: number | null };

export function midrank<Row extends { securityId: string }>(values: readonly Row[], read: (row: Row) => number) {
  const result = new Map<string, number>();
  let before = 0;
  for (const [, group] of [...Map.groupBy(values, read)].sort(([a], [b]) => a - b)) {
    const rank = 2 * before + group.length;
    for (const row of group) result.set(row.securityId, rank);
    before += group.length;
  }
  return result;
}

function compare(rows: readonly RankRow[], method: "candidate" | "cashStatementCandidate", proxy: "operatingCashProxy" | "ownerCashProxy") {
  const paired = rows.filter((row) => row[method] !== null && row[proxy] !== null);
  const gaps = midrank(paired, (row) => row.gap);
  const scores = (field: typeof method | typeof proxy) => {
    const quality = midrank(paired, (row) => row[field]!);
    return paired.map(({ securityId, issuerId }) =>
      ({ securityId, issuerId, score: (gaps.get(securityId)! + quality.get(securityId)!) / 2 }));
  };
  const reference = scores(proxy);
  const candidate = scores(method);
  let reversedPairs = 0;
  for (const [i, row] of candidate.entries()) {
    for (let j = 0; j < i; j++) {
      if ((row.score - candidate[j].score) * (reference[i].score - reference[j].score) < 0) reversedPairs++;
    }
  }
  return {
    proxyWithData: rows.filter((row) => row[proxy] !== null).length,
    pairedSecurities: paired.length, pairedIssuers: new Set(paired.map(({ issuerId }) => issuerId)).size, reversedPairs,
    changedMidranks: candidate.filter((row, i) => row.score !== reference[i].score).length,
    candidateTopFifth: selectTopFifth(candidate).intended,
    proxyTopFifth: selectTopFifth(reference).intended,
  };
}

function newestAnnual(filings: readonly SecSubmission[], formation: string) {
  const recent = filings.filter((f) => f.form === "10-K" && f.fiscalPeriod === "FY" &&
    distance(f.periodEnd, formation) >= 0 && distance(f.periodEnd, formation) <= 470)
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd) || a.filed.localeCompare(b.filed));
  const original = recent[0];
  if (original && filings.some((f) => f.form === "10-K/A" && f.periodEnd === original.periodEnd && f.filed >= original.filed)) return null;
  return original ?? null;
}

async function screen(decisions: string, inputs: string, output: string) {
  const manifestBytes = readFileSync(join(decisions, "manifest.json"));
  const manifest = JSON.parse(manifestBytes.toString()) as {
    schemaVersion: number; decisionAt: string; originalHoldings: number; artifacts: Record<string, string>; sources: Record<string, string>;
  };
  const checked = (path: string, sha: string) => {
    const bytes = readFileSync(path);
    if (hash(bytes) !== sha) throw new Error(`Input hash differs from the frozen decision: ${basename(path)}`);
    return bytes;
  };
  const rows = checked(join(decisions, "decisions.jsonl"), manifest.artifacts["decisions.jsonl"])
    .toString().trim().split("\n").map((line): Row => JSON.parse(line));
  const date = manifest.decisionAt.slice(0, 10);
  if (manifest.schemaVersion !== 2 || !isDate(date) || rows.length !== manifest.originalHoldings ||
      new Set(rows.map(({ securityId }) => securityId)).size !== rows.length || rows.some((row) => row.decisionAt !== manifest.decisionAt)) {
    throw new Error("The diagnostic requires the frozen version 2 decision roster.");
  }
  const archives = readdirSync(join(inputs, "sec")).sort().filter((file) => /^\d{4}q[1-4]\.zip$/.test(file))
    .map((file) => join(inputs, "sec", file));
  if (archives.length !== Object.keys(manifest.sources).filter((file) => file.endsWith(".zip")).length) {
    throw new Error("The frozen decision's SEC catalog set is incomplete.");
  }
  for (const path of archives) checked(path, manifest.sources[basename(path)]);
  const filings = Map.groupBy((await readSecSubmissions(archives, { closeAt: manifest.decisionAt, date })).values(), ({ cik }) => cik);
  const eligible = rows.flatMap((row) => row.route === "operating" && row.issuerId && /^\d{10}$/.test(row.issuerId) &&
    Number.isFinite(row.forecast?.fairValueUpsidePct) ? [{ ...row, issuerId: row.issuerId, gap: row.forecast!.fairValueUpsidePct! }] : []);
  const byIssuer = new Map([...Map.groupBy(eligible, ({ issuerId }) => issuerId)].map(([issuerId]) => {
    const filing = newestAnnual(filings.get(issuerId) ?? [], date);
    const file = `CIK${issuerId}.json.gz`;
    const path = join(inputs, "company-facts", file);
    if (!filing || !existsSync(path) || !manifest.sources[file]) return [issuerId, null];
    const document = JSON.parse(gunzipSync(checked(path, manifest.sources[file])).toString()) as { cik: number; facts: { "us-gaap"?: UsaFacts } };
    if (String(document.cik).padStart(10, "0") !== issuerId) throw new Error(`Facts belong to another issuer: ${file}`);
    const [exact] = companyFactsAtDecision(path, issuerId, [filing], { closeAt: manifest.decisionAt, date }).filings;
    if (!exact) return [issuerId, null];
    return [issuerId, { filing: { ...exact, archive: basename(exact.archive) }, companyFactsSha256: manifest.sources[file],
      ...filedProfitability(document.facts["us-gaap"] ?? {}, exact.accession, exact.periodEnd) }];
  }));
  const ranked = eligible.map(({ securityId, issuerId, gap }): RankRow => {
    const result = byIssuer.get(issuerId);
    return { securityId, issuerId, gap, candidate: result?.candidate ?? null, cashStatementCandidate: result?.cashStatementCandidate ?? null,
      operatingCashProxy: result?.operatingCashProxy ?? null, ownerCashProxy: result?.ownerCashProxy ?? null };
  });
  const absence = new Map<string, number>();
  for (const result of byIssuer.values()) {
    for (const key of result?.missing ?? ["unavailableCurrentOriginal10KOrPinnedFacts"]) absence.set(key, (absence.get(key) ?? 0) + 1);
  }
  const sourceDigests = Object.fromEntries(["valuation-research-profitability.ts", "valuation-research-sec.ts",
    "valuation-research-time.ts", "valuation-research-portfolio.ts", "../src/lib/market-price.ts"].map((file) =>
    [file, hash(readFileSync(new URL(file, import.meta.url)))]));
  const report = { schemaVersion: 1, mode: "development-input-feasibility", formation: date,
    decisionManifestSha256: hash(manifestBytes), sourceDigests, runtime: process.version,
    sourceDecisionRows: rows.length, eligibleSecurities: eligible.length, eligibleIssuers: byIssuer.size,
    completeCandidateIssuers: [...byIssuer.values()].filter((result) => result?.candidate != null).length,
    issuerMissingFields: Object.fromEntries([...absence].sort(([a], [b]) => a.localeCompare(b))),
    completeCashStatementCandidateIssuers: [...byIssuer.values()].filter((result) => result?.cashStatementCandidate != null).length,
    comparison: {
      balanceSheet: { operatingCash: compare(ranked, "candidate", "operatingCashProxy"), ownerCash: compare(ranked, "candidate", "ownerCashProxy") },
      cashFlowStatement: { operatingCash: compare(ranked, "cashStatementCandidate", "operatingCashProxy"),
        ownerCash: compare(ranked, "cashStatementCandidate", "ownerCashProxy") },
    },
    issuers: Object.fromEntries(byIssuer), rows: ranked };
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [decisions, inputs, output] = process.argv.slice(2);
  if (!decisions || !inputs || !output || process.argv.length !== 5) {
    throw new Error("Usage: valuation-research-profitability.ts DECISION_DIRECTORY INPUT_DIRECTORY OUTPUT_JSON");
  }
  await screen(decisions, inputs, output);
}
