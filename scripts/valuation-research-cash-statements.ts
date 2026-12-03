import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { fileHash } from "./valuation-research-pilot.ts";
import { flowTags, readSecSubmissions, reportedMonth, tsv, type SecSubmission } from "./valuation-research-sec.ts";
import { filingAvailableAt } from "./valuation-research-time.ts";

type Context = { accession: string; periodEnd: string; operatingCashFlow: number; revenue: number; capex: number;
  accounting: { businessAcquisitions: { value: number } | null } };
type Cohort = { summary: { decisionAt: string; manifestSha256: string; coherentCore: number; aggregateWorkingCapital: number };
  rows: { issuerId: string; coherent: boolean; capitalChangeUsable: boolean; depreciation: boolean; reviews: Context[] }[] };
type Line = { report: number; line: number; tag: string; taxonomy: string; label: string; negating: boolean };
type ValuedLine = Line & { amount: number };
type Statement = { filing: SecSubmission; lines: Line[]; figures: Map<string, number | null> };

const store = ".valuation-backtest/snapshots/objects";
const dollarsInMillion = 1e6;
const operatingCash = new Set(["NetCashProvidedByUsedInOperatingActivities",
  "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"]);
const startingProfit = new Set(["NetIncomeLoss", "ProfitLoss", "IncomeLossFromContinuingOperations",
  "NetIncomeLossAvailableToCommonStockholdersBasic"]);
const workingCapital = /^IncreaseDecreaseIn(?:Accounts(?:NotesAndOther)?Receivable(?:Trade|AndOtherReceivables)?|Receivables|TradeAndOtherReceivables|Inventories|Inventory|Prepaid(?:Expense|Expenses|ExpenseAndOtherAssets|ExpensesAndOtherCurrentAssets)|OtherCurrentAssets|AccountsPayable(?:Trade|AndAccruedLiabilities|AndOtherCurrentLiabilities)?|TradeAccountsPayable|AccruedLiabilities|OtherAccruedLiabilities|AccruedExpenses|OtherOperatingCurrentLiabilities|OtherCurrentLiabilities|DeferredRevenue(?:AndContractLiabilities|Current)?|ContractWithCustomer(?:Asset|Liability)|BillingInExcessOfCostOfEarnings|CostsAndEstimatedEarningsInExcessOfBillingsOnUncompletedContracts)$/;
const taxesOrFinancing = /IncomeTaxes|InterestPayable|InterestReceivable|Derivatives?|CustomerFinancing|FinancingReceivables|FinancingActivities|LoanReceivables/i;
const otherAdjustments = /^(?:Depreciation(?:DepletionAndAmortization|AndAmortization)?|AmortizationOfIntangibleAssets|ShareBasedCompensation|DeferredIncomeTaxExpenseBenefit|DeferredIncomeTaxesAndTaxCredits|OtherNoncashIncomeExpense|OtherNoncashItemsThatIndividuallyAreLessThan5PercentOfNetCashProvidedByUsedInOperatingActivities|IncreaseDecreaseInOtherNoncurrentLiabilities|IncreaseDecreaseInPensionAndPostretirementObligations|PensionAndOtherPostretirementDefinedBenefitPlansNetPeriodicBenefitCost|PaymentsForDefinedBenefitPensionPlans|ExcessTaxBenefitFromShareBasedCompensationOperatingActivities|Impairment(?:Of.*|Loss)|GoodwillImpairmentLoss|(?:GainLoss|LossGain)On(?:Disposition|Disposal|Sale|Extinguishment).*)$/;
const aggregateOperatingCapital = "IncreaseDecreaseInOperatingCapital";
const acquisition = "PaymentsToAcquireBusinessesNetOfCashAcquired";
const capitalExpenditures = new Set(flowTags.capex);
const receivables = /^IncreaseDecreaseIn(?:AccountsReceivable(?:Trade)?|Receivables)$/;
const ambiguousReceivables = /(?:AccountsAnd|TradeAndOther|NotesAndOther|LongTerm|Financ(?:e|ing)|Loan)Receivables?/i;

function objectBytes(digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid research object identifier.");
  const bytes = readFileSync(join(store, digest));
  if (sha256(bytes) !== digest) throw new Error(`Invalid research object hash ${digest}.`);
  return bytes;
}

function json<T>(bytes: Buffer): T {
  return JSON.parse(bytes.toString("utf8")) as T;
}

function numericKey(tag: string, taxonomy: string, month: string) {
  return `${tag}\t${taxonomy}\t${month}`;
}

async function readStatements(path: string, filings: readonly SecSubmission[], contexts: Map<string, Set<string>>) {
  const statements = new Map(filings.map((filing) => [filing.accession, { filing, lines: [], figures: new Map() } as Statement]));
  const tags = new Map<string, Set<string>>();
  await tsv(path, "pre.txt", (row, col) => {
    const accession = row[col.adsh];
    const statement = statements.get(accession);
    if (!statement || row[col.stmt] !== "CF" || row[col.inpth] !== "0") return;
    const report = Number(row[col.report]);
    const line = Number(row[col.line]);
    const sign = row[col.negating];
    if (!Number.isSafeInteger(report) || !Number.isSafeInteger(line) || !["0", "1"].includes(sign)) {
      throw new Error(`Malformed cash-flow presentation row ${accession}.`);
    }
    const tag = row[col.tag];
    const taxonomy = row[col.version];
    statement.lines.push({ report, line, tag, taxonomy, label: row[col.plabel], negating: sign === "1" });
    const keys = tags.get(accession) ?? new Set();
    keys.add(`${tag}\t${taxonomy}`);
    tags.set(accession, keys);
  });
  await tsv(path, "num.txt", (row, col) => {
    const accession = row[col.adsh];
    const statement = statements.get(accession);
    if (!statement || row[col.uom] !== "USD" || row[col.qtrs] !== "4" || row[col.coreg] || row[col.segments]) return;
    const date = row[col.ddate];
    const month = `${date.slice(0, 4)}-${date.slice(4, 6)}`;
    if (!contexts.get(accession)?.has(month)) return;
    const tag = row[col.tag];
    const taxonomy = row[col.version];
    const amount = Number(row[col.value]);
    if (!tags.get(accession)?.has(`${tag}\t${taxonomy}`) || !row[col.value] || !Number.isFinite(amount)) return;
    const key = numericKey(tag, taxonomy, month);
    const previous = statement.figures.get(key);
    statement.figures.set(key, previous === undefined || previous === amount ? amount : null);
  });
  return statements;
}

function isWorkingCapital(line: ValuedLine) {
  return line.taxonomy.startsWith("us-gaap/") && workingCapital.test(line.tag) &&
    !taxesOrFinancing.test(line.label.replaceAll(/[^a-z]/gi, ""));
}

function operatingBridge(statement: Statement, context: Context) {
  const month = reportedMonth(context.periodEnd);
  const matchingCash = [...Map.groupBy(statement.lines, ({ report }) => report)].flatMap(([report, lines]) => {
    const candidates = lines.filter(({ tag, taxonomy, negating }) => operatingCash.has(tag) && taxonomy.startsWith("us-gaap/") &&
      !negating && Math.abs((statement.figures.get(numericKey(tag, taxonomy, month)) ?? Infinity) -
        context.operatingCashFlow * dollarsInMillion) < 1);
    return candidates.length === 1 ? [{ report, lines, total: candidates[0] }] : [];
  });
  if (matchingCash.length !== 1) return { status: "missing-or-ambiguous-operating-cash-statement" } as const;
  const { report, lines, total } = matchingCash[0];
  const values: ValuedLine[] = [];
  const seenOperatingTags = new Set<string>();
  for (const line of lines.toSorted((a, b) => a.line - b.line)) {
    const key = numericKey(line.tag, line.taxonomy, month);
    const value = statement.figures.get(key);
    if (value === null) return { status: "conflicting-consolidated-context" } as const;
    if (value === undefined) continue;
    if (line.line < total.line && seenOperatingTags.has(key)) return { status: "repeated-operating-line" } as const;
    if (line.line < total.line) seenOperatingTags.add(key);
    values.push({ ...line, amount: line.negating ? -value : value });
  }
  const opLines = values.filter(({ line }) => line < total.line);
  const components = opLines.filter(isWorkingCapital);
  const subtotal = opLines.find(({ tag, taxonomy }) => tag === aggregateOperatingCapital && taxonomy.startsWith("us-gaap/"));
  const first = opLines[0];
  const residual = context.operatingCashFlow * dollarsInMillion - opLines.reduce((sum, { amount }) => sum + amount, 0);
  const reconciled = !!first && startingProfit.has(first.tag) && first.taxonomy.startsWith("us-gaap/") && Math.abs(residual) < 1;
  const unclassified = opLines.slice(1).filter((line) => line.amount !== 0 && !isWorkingCapital(line) &&
    line.tag !== aggregateOperatingCapital && !taxesOrFinancing.test(`${line.tag} ${line.label}`) &&
    !(line.taxonomy.startsWith("us-gaap/") && otherAdjustments.test(line.tag)));
  const receivableLines = components.filter(({ tag }) => receivables.test(tag));
  const receivableCashEffect = reconciled && receivableLines.length === 1 &&
    !opLines.some(({ tag }) => ambiguousReceivables.test(tag)) ? receivableLines[0].amount / dollarsInMillion : null;
  const capexLines = values.filter(({ tag, taxonomy, line, amount }) => line > total.line && taxonomy.startsWith("us-gaap/") &&
    capitalExpenditures.has(tag) && Math.abs(amount + context.capex * dollarsInMillion) < 1);
  const reportedCapex = capexLines.length === 1 ? -capexLines[0].amount / dollarsInMillion : null;
  const acquisitions = values.filter(({ tag, taxonomy }) => tag === acquisition && taxonomy.startsWith("us-gaap/"));
  const filedAcquisitions = context.accounting.businessAcquisitions?.value ?? null;
  const acquisitionAmount = acquisitions.length === 1 && acquisitions[0].line > total.line && acquisitions[0].amount <= 0 ?
    Math.abs(acquisitions[0].amount) / dollarsInMillion : null;
  const cashAcquisitions = acquisitionAmount !== null && filedAcquisitions !== null && acquisitionAmount !== filedAcquisitions ? null :
    acquisitionAmount ?? filedAcquisitions;
  const materialAcquisition = cashAcquisitions === null ? null : cashAcquisitions >= 0.05 * context.revenue;
  const completeComponents = reconciled && components.length > 0 && !subtotal && !unclassified.length;
  return { status: "statement-identified" as const, report, totalLine: total.line, reconciled, residual,
    componentCashEffect: components.length ? components.reduce((sum, { amount }) => sum + amount, 0) / dollarsInMillion : null,
    aggregateCashEffect: subtotal ? subtotal.amount / dollarsInMillion : null,
    completeComponents, receivableCashEffect, reportedCapex, cashAcquisitions, materialAcquisition,
    unclassifiedTags: unclassified.map(({ tag }) => tag), values };
}

async function audit(inputReceiptPath: string, output: string, rawDirectories: string[]) {
  const receiptBytes = readFileSync(inputReceiptPath);
  const input = json<{ detail: { sha256: string }; formations: Cohort["summary"][] }>(receiptBytes);
  const cohorts = json<Cohort[]>(gunzipSync(objectBytes(input.detail.sha256)));
  if (JSON.stringify(cohorts.map(({ summary }) => summary)) !== JSON.stringify(input.formations)) {
    throw new Error("Formation receipt and audited inputs disagree.");
  }
  const sourceMaps = new Map(cohorts.map(({ summary }) => [summary.decisionAt,
    json<{ sources: Record<string, string> }>(objectBytes(summary.manifestSha256)).sources]));
  const archiveHashes = new Map<string, string>();
  for (const sources of sourceMaps.values()) {
    for (const [name, digest] of Object.entries(sources).filter(([file]) => /^\d{4}q[1-4]\.zip$/.test(file))) {
      const previous = archiveHashes.get(name);
      if (previous && previous !== digest) throw new Error(`Conflicting frozen archives for ${name}.`);
      archiveHashes.set(name, digest);
    }
  }
  const contexts = new Map<string, Set<string>>();
  for (const { rows } of cohorts) {
    for (const { coherent, reviews } of rows) {
      if (!coherent) continue;
      for (const { accession, periodEnd } of reviews) {
        const months = contexts.get(accession) ?? new Set();
        months.add(reportedMonth(periodEnd));
        contexts.set(accession, months);
      }
    }
  }
  const paths = [];
  for (const [name, digest] of [...archiveHashes].sort(([a], [b]) => a.localeCompare(b))) {
    const path = rawDirectories.map((directory) => join(directory, name)).find(existsSync);
    if (!path || await fileHash(path) !== digest) throw new Error(`Frozen SEC archive ${name} is unavailable.`);
    paths.push(path);
  }
  const final = cohorts.at(-1)!.summary.decisionAt;
  const submissions = await readSecSubmissions(paths, { date: final.slice(0, 10), closeAt: final });
  const usable = [...submissions.values()].filter(({ accession, form }) => contexts.has(accession) && /^10-K(?:\/A)?$/.test(form));
  const statements = new Map<string, Statement>();
  for (const [path, filings] of Map.groupBy(usable, ({ archive }) => archive)) {
    const found = await readStatements(path, filings, contexts);
    for (const [accession, statement] of found) statements.set(accession, statement);
  }
  const details = cohorts.map(({ summary, rows }) => {
    const formation = { date: summary.decisionAt.slice(0, 10), closeAt: summary.decisionAt };
    const histories = rows.filter(({ coherent }) => coherent).map(({ issuerId, reviews, capitalChangeUsable, depreciation }) => {
      const periods = reviews.map((context) => {
        const statement = statements.get(context.accession);
        if (statement && statement.filing.cik !== issuerId) throw new Error(`Issuer mismatch for ${context.accession}.`);
        const archive = statement && basename(statement.filing.archive);
        const source = archive ? sourceMaps.get(summary.decisionAt)?.[archive] : undefined;
        const result = statement && source && filingAvailableAt(statement.filing, formation) ? operatingBridge(statement, context) :
          { status: "missing-pre-cutoff-annual-presentation" } as const;
        return { accession: context.accession, periodEnd: context.periodEnd, archive: source ? archive : null,
          archiveSha256: source ?? null, ...result };
      });
      const identified = periods.every((period) => period.status === "statement-identified");
      const reconciled = periods.every((period) => period.status === "statement-identified" && period.reconciled);
      const componentHistories = periods.every((period) => period.status === "statement-identified" &&
        period.reconciled && period.componentCashEffect !== null);
      const completeComponents = periods.every((period) => period.status === "statement-identified" && period.completeComponents);
      const receivablesCovered = periods.every((period) => period.status === "statement-identified" && period.receivableCashEffect !== null);
      const capexCovered = periods.every((period) => period.status === "statement-identified" && period.reportedCapex !== null);
      const acquisitionCovered = periods.every((period) => period.status === "statement-identified" && period.materialAcquisition !== null);
      const materialAcquisition = periods.some((period) => period.status === "statement-identified" && period.materialAcquisition === true);
      return { issuerId, periods, identified, reconciled, componentHistories, completeComponents, receivablesCovered, capexCovered,
        acquisitionCovered, materialAcquisition,
        provisionalInvestedCapitalInputs: completeComponents && acquisitionCovered && !materialAcquisition && depreciation && capitalChangeUsable };
    });
    return { formation: formation.date, sourceCoherentCore: summary.coherentCore, priorAggregateOnly: summary.aggregateWorkingCapital, histories };
  });
  const compressed = gzipSync(JSON.stringify(details) + "\n");
  const detailSha256 = sha256(compressed);
  const detailPath = join(store, detailSha256);
  if (existsSync(detailPath)) objectBytes(detailSha256);
  else writeFileSync(detailPath, compressed, { flag: "wx" });
  const summary = details.map(({ histories, ...formation }) => ({ ...formation,
    identified: histories.filter((row) => row.identified).length,
    reconciled: histories.filter((row) => row.reconciled).length,
    componentHistories: histories.filter((row) => row.componentHistories).length,
    completeComponents: histories.filter((row) => row.completeComponents).length,
    receivablesCovered: histories.filter((row) => row.receivablesCovered).length,
    capexCovered: histories.filter((row) => row.capexCovered).length,
    acquisitionCovered: histories.filter((row) => row.acquisitionCovered).length,
    materialAcquisition: histories.filter((row) => row.materialAcquisition).length,
    provisionalInvestedCapitalInputs: histories.filter((row) => row.provisionalInvestedCapitalInputs).length }));
  const report = { schemaVersion: 1, inputReceiptSha256: sha256(receiptBytes), runtime: process.version,
    protocol: {
      context: "Same frozen accession and issuer, available on formation, 10-K or 10-K/A, consolidated USD, four quarters and nearest fiscal month end. Require one matching operating cash total and apply the filer presentation sign.",
      cashBridge: "Require tagged starting profit and agreement within one dollar after adding the presented operating rows. Preserve unknown line roles. Review rounded figures or ambiguous line joins on the original filing.",
      componentCoverage: "Recognized operating-capital component in each reconciled year. Full component coverage requires separate details and no unclassified nonzero operating rows. A tagged subtotal requires a separate scope review.",
      receivablesCoverage: "One separately reported accounts or trade receivable change without a broader or financing-receivable line in each reconciled year. Generic receivables labels are included in this screen and require issuer scope review before modeling.",
      capexCoverage: "One filed purchase line after the operating subtotal that independently matches the frozen annual cash capex. This checks presentation and amounts for three fiscal years.",
      acquisitionScreen: "Flag a disclosed cash acquisition at or above 5% of sales in any historical year. Additional noncash consideration, divestitures, and fiscal scope still need review before a comparable forecast. Missing acquisition disclosures remain unresolved.",
    },
    sourceSha256: Object.fromEntries(["valuation-research-cash-statements.ts", "valuation-research-sec.ts", "valuation-research-time.ts", "valuation-research-pilot.ts"].map((file) =>
      [file, sha256(readFileSync(new URL(file, import.meta.url)))])),
    archiveSha256: Object.fromEntries([...archiveHashes].sort(([a], [b]) => a.localeCompare(b))),
    detail: { sha256: detailSha256, bytes: compressed.length }, formations: summary };
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
}

const [receipt, output, ...rawDirectories] = process.argv.slice(2);
if (!receipt || !output || !rawDirectories.length) {
  throw new Error("Usage: valuation-research-cash-statements.ts FORMATION_INPUT_RECEIPT NEW_RECEIPT_JSON SEC_ARCHIVE_DIRECTORIES...");
}
await audit(receipt, output, rawDirectories);
