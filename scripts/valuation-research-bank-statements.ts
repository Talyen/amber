import { tsv } from "./valuation-research-sec.ts";
import { isDate } from "./valuation-research-time.ts";

type Unit = "USD" | "shares";
type Fact = { accn: string; start?: string; end: string; val: number };
export type CompanyFacts = { cik: number; facts: Record<string, Record<string, { units: Partial<Record<Unit, Fact[]>> }>> };
type Value = { tag: string; value: number; unit: Unit; start?: string; end: string; origin: "company-facts" | "primary-statement" };
type Numeric = { tag: string; version: string; end: string; quarters: number; unit: Unit; value: number };
type Line = { report: string; line: number; tag: string; version: string; label: string; sign: number };
export type PrimaryStatement = { archive: string; balance: Line[]; numbers: Numeric[] };

const commonLines = new Set([
  "CommonStockValue", "AdditionalPaidInCapitalCommonStock", "RetainedEarningsAccumulatedDeficit",
  "AccumulatedOtherComprehensiveIncomeLossNetOfTax", "TreasuryStockValue",
]);
const known = {
  stockholders: ["StockholdersEquity"],
  preferred: ["PreferredStockIncludingAdditionalPaidInCapital", "PreferredStockCarryingValue"],
  preferredShareCount: ["PreferredStockSharesOutstanding", "PreferredStockSharesIssued"],
  commonShares: ["CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding"],
  commonIncome: ["NetIncomeLossAvailableToCommonStockholdersBasic"],
  parentIncome: ["NetIncomeLoss"],
  preferredAdjustment: ["PreferredStockDividendsAndOtherAdjustments"],
  dividends: ["PaymentsOfDividendsCommonStock"],
  repurchases: ["PaymentsForRepurchaseOfCommonStock", "PurchaseOfTreasuryShares"],
  goodwill: ["Goodwill"],
  otherIntangibles: ["IntangibleAssetsNetExcludingGoodwill"],
  creditProvision: ["ProvisionForLoanAndLeaseLosses", "ProvisionForLoanLeaseAndOtherLosses"],
  chargeOffs: ["FinancingReceivableAllowanceForCreditLossesWriteOffs"],
  recoveries: ["FinancingReceivableAllowanceForCreditLossesRecoveries"],
  comprehensive: ["OtherComprehensiveIncomeLossNetOfTax"],
};
const preferredLine = /^(?:total )?(?:perpetual )?preferred (?:stock|equity|shares)(?:$|[\s,(])/i;
const tags = new Set([...Object.values(known).flat(), ...commonLines]);
const dateKey = (value: string) => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;

export async function extractPrimaryStatements(archives: ReadonlyMap<string, string>, wanted: ReadonlySet<string>) {
  const primary = new Map<string, PrimaryStatement>();
  for (const [filename, path] of archives) {
    const found = new Map<string, PrimaryStatement>();
    await tsv(path, "sub.txt", (row, columns) => {
      const accession = row[columns.adsh];
      if (wanted.has(accession)) found.set(accession, { archive: filename, balance: [], numbers: [] });
    });
    if (!found.size) continue;
    await tsv(path, "pre.txt", (row, columns) => {
      const filing = found.get(row[columns.adsh]);
      if (!filing || row[columns.stmt] !== "BS") return;
      filing.balance.push({ report: row[columns.report], line: Number(row[columns.line]), tag: row[columns.tag],
        version: row[columns.version], label: row[columns.plabel], sign: row[columns.negating] === "1" ? -1 : 1 });
    });
    await tsv(path, "num.txt", (row, columns) => {
      const filing = found.get(row[columns.adsh]);
      if (!filing) return;
      const tag = row[columns.tag];
      const version = row[columns.version];
      const unit = row[columns.uom];
      const valueText = row[columns.value];
      const end = dateKey(row[columns.ddate]);
      if (!tags.has(tag) || !/^(?:us-gaap|dei)\//.test(version) || (unit !== "USD" && unit !== "shares") ||
          row[columns.segments] || row[columns.coreg] || !valueText || !isDate(end) || !Number.isFinite(Number(valueText))) return;
      filing.numbers.push({ tag, version, end, quarters: Number(row[columns.qtrs]), unit, value: Number(valueText) });
    });
    for (const [accession, evidence] of found) {
      if (primary.has(accession)) throw new Error(`Original accession appears in multiple bulk source files: ${accession}`);
      primary.set(accession, evidence);
    }
  }
  return primary;
}

export function exactStatement(cik: string, accession: string, period: { end: string; start: string; quarters: number;
  comparativeEnd: string; comparativeStart: string }, input: CompanyFacts, statement?: PrimaryStatement) {
  const { end, start: periodStart, quarters, comparativeEnd, comparativeStart } = period;
  if (String(input.cik).padStart(10, "0") !== cik) throw new Error(`Company Facts issuer mismatch for ${cik}`);
  const fact = (orderedTags: readonly string[], unit: Unit, target: string, duration: number, start?: string): Value | null => {
    for (const tag of orderedTags) {
      const company = ["us-gaap", "dei"].flatMap((taxonomy) => input.facts[taxonomy]?.[tag]?.units[unit] ?? [])
        .filter((row) => row.accn === accession && row.end === target && row.start === start && Number.isFinite(row.val));
      const bulk = (statement?.numbers ?? []).filter((row) => row.tag === tag && row.end === target && row.quarters === duration && row.unit === unit);
      const values = new Set([...company.map(({ val }) => val), ...bulk.map(({ value }) => value)]);
      if (values.size > 1) return null;
      if (values.size === 1) return { tag, value: [...values][0], unit, start: company.length ? start : undefined, end: target,
        origin: company.length ? "company-facts" : "primary-statement" };
    }
    return null;
  };
  const preferred = fact(known.preferred, "USD", end, 0);
  const preferredShares = fact(known.preferredShareCount, "shares", end, 0);
  const stockholders = fact(known.stockholders, "USD", end, 0);
  let commonBook = stockholders && preferred && preferred.value >= 0 && (preferredShares?.value !== 0 || preferred.value === 0) ? {
    value: stockholders.value - preferred.value, basis: "reported-preferred-carrying-value", inputs: [stockholders, preferred],
  } : null;
  if (!commonBook && stockholders && !preferred && preferredShares?.value === 0) {
    commonBook = { value: stockholders.value, basis: "explicit-zero-preferred-shares", inputs: [stockholders, preferredShares] };
  }
  if (!commonBook && stockholders && !preferred && !preferredShares && statement) {
    const originals = statement.balance.filter((line) => line.tag === stockholders.tag);
    const closed = originals.flatMap((closing) => {
      const lines = statement.balance.filter((line) => line.report === closing.report && line.line < closing.line).sort((a, b) => b.line - a.line);
      const liabilities = lines.find((line) => line.tag === "Liabilities");
      if (!liabilities) return [];
      const components = lines.filter((line) => line.line > liabilities.line);
      if (components.some((line) => preferredLine.test(line.label) || !commonLines.has(line.tag)) ||
          !components.some((line) => line.tag === "CommonStockValue") ||
          !components.some((line) => line.tag === "AdditionalPaidInCapitalCommonStock") ||
          !components.some((line) => line.tag === "RetainedEarningsAccumulatedDeficit") ||
          new Set(components.map(({ tag }) => tag)).size !== components.length) return [];
      const values = components.flatMap((line) => {
        const value = fact([line.tag], "USD", end, 0);
        return value ? [{ ...value, signedValue: value.value * line.sign, line: line.line, label: line.label }] : [];
      });
      return values.length === components.length && values.reduce((sum, { signedValue }) => sum + signedValue, 0) === stockholders.value ? [values] : [];
    });
    if (closed.length === 1) commonBook = { value: stockholders.value, basis: "fully-reconciled-common-only-balance-sheet",
      inputs: [stockholders, ...closed[0]] };
  }
  const earnings = (target: string, start: string) => {
    const direct = fact(known.commonIncome, "USD", target, quarters, start);
    if (direct) return { value: direct.value, basis: "filed-common-earnings", inputs: [direct] };
    const income = fact(known.parentIncome, "USD", target, quarters, start);
    const adjustments = fact(known.preferredAdjustment, "USD", target, quarters, start);
    return income && adjustments ? { value: income.value - adjustments.value, basis: "filed-parent-earnings-less-preferred-adjustments",
      inputs: [income, adjustments] } : null;
  };
  const shares = fact(known.commonShares, "shares", end, 0);
  const income = earnings(end, periodStart);
  return { commonBook, commonShares: shares && shares.value > 0 ? shares : null, commonEarnings: income,
    priorYearComparativeEarnings: quarters < 4 ? earnings(comparativeEnd, comparativeStart) : null,
    tangibleInputs: { goodwill: fact(known.goodwill, "USD", end, 0), otherIntangibles: fact(known.otherIntangibles, "USD", end, 0) },
    distributions: { dividends: fact(known.dividends, "USD", end, quarters, periodStart),
      repurchases: fact(known.repurchases, "USD", end, quarters, periodStart) },
    credit: { provision: fact(known.creditProvision, "USD", end, quarters, periodStart),
      chargeOffs: fact(known.chargeOffs, "USD", end, quarters, periodStart),
      recoveries: fact(known.recoveries, "USD", end, quarters, periodStart) },
    comprehensive: fact(known.comprehensive, "USD", end, quarters, periodStart),
    primaryStatementArchive: statement?.archive ?? null };
}
