import type { CompanyFacts } from "./valuation-research-bank-statements.ts";

type Unit = "shares" | "USD";
export type BalanceLine = { report: number; line: number; tag: string; version: string; label: string; sign: number };
export type CapitalExtract = { period: string; balanceLines: BalanceLine[];
  numbers: { tag: string; version: string; unit: Unit; value: string; commonStockDimension?: string }[] };
type Fact = { value: number; tag: string; unit: Unit };

const preferredShares = ["PreferredStockSharesOutstanding", "PreferredStockSharesIssued"];
const preferredCapital = ["PreferredStockIncludingAdditionalPaidInCapital", "PreferredStockCarryingValue", "PreferredStockValue",
  "PreferredStockValueOutstanding", "AdditionalPaidInCapitalPreferredStock"];
const preferred = new Set([...preferredCapital, ...preferredShares]);
const commonCapital = new Set(["CommonStockValue", "AdditionalPaidInCapitalCommonStock", "RetainedEarningsAccumulatedDeficit",
  "AccumulatedOtherComprehensiveIncomeLossNetOfTax", "TreasuryStockValue", "UnearnedEmployeeStockOwnershipPlanShares"]);
const equityLabel = /\bpreferred (?:stock|equity|shares)\b/i;
const noShares = /\b(?:none issued|no (?:preferred )?shares (?:issued|outstanding)|no (?:preferred )?(?:stock|shares) (?:were|are) outstanding)\b/i;

function factValues(input: CompanyFacts, accession: string, source: CapitalExtract, tags: readonly string[], unit: Unit) {
  return [...tags].flatMap((tag): Fact[] => {
    const tagged = ["us-gaap", "dei"].flatMap((taxonomy) => input.facts[taxonomy]?.[tag]?.units[unit] ?? [])
      .filter(({ accn, start, end, val }) => accn === accession && start === undefined && end === source.period && Number.isSafeInteger(val))
      .map(({ val }) => val);
    const primary = source.numbers.filter((item) => item.tag === tag && item.unit === unit && !item.commonStockDimension && /^(?:us-gaap|dei)\//.test(item.version))
      .map(({ value }) => Number(value)).filter(Number.isSafeInteger);
    return [...new Set([...tagged, ...primary])].map((value) => ({ value, tag, unit }));
  });
}

function commonBook(cik: string, accession: string, source: CapitalExtract, input: CompanyFacts) {
  const balances = factValues(input, accession, source, ["StockholdersEquity"], "USD");
  if (balances.length !== 1) return null;
  const [total] = balances;
  if (total.value <= 0) return null;
  const closingRows = source.balanceLines.filter(({ tag }) => tag === total.tag);
  if (closingRows.length !== 1) return null;
  const [closing] = closingRows;
  const face = source.balanceLines.filter(({ report, line }) => report === closing.report && line < closing.line)
    .sort((a, b) => a.line - b.line);
  const liabilityTotal = face.findLast(({ tag }) => tag === "Liabilities");
  if (!liabilityTotal) return null;
  const equity = face.filter(({ line, tag }) => line > liabilityTotal.line && !tag.endsWith("Abstract"));
  const classLines = equity.filter(({ tag, label }) => preferred.has(tag) || equityLabel.test(label));
  const hasTemporaryEquity = equity.some(({ tag, label }) => /^(?:TemporaryEquity|RedeemablePreferred)/.test(tag) ||
    /(?:^|\s)(?:mandatorily )?redeemable preferred/i.test(label));
  if (hasTemporaryEquity) return null;
  const capitals = factValues(input, accession, source, preferredCapital, "USD");
  const counts = factValues(input, accession, source, preferredShares, "shares");
  if (classLines.some(({ label }) => noShares.test(label)) &&
      ![...capitals, ...counts].some(({ value }) => value !== 0) &&
      classLines.every(({ tag, label }) => preferred.has(tag) || noShares.test(label)) &&
      equity.some(({ tag }) => tag === "CommonStockValue")) {
    return { cik, accession, value: total.value, basis: "explicit-no-issued-preferred-stock-on-balance-sheet", total,
      lineEvidence: classLines } as const;
  }
  // Standard preferred cost, par and surplus lines are only combined here if the
  // remaining stockholders' equity lines are all explicitly common components.
  const preferredLines = equity.filter(({ tag }) => preferredCapital.includes(tag));
  const whollyCommon = equity.filter(({ tag }) => commonCapital.has(tag) || tag === "AdditionalPaidInCapital");
  if (!preferredLines.length || equity.some(({ tag }) => tag === "AdditionalPaidInCapital") ||
      (preferredLines.length > 1 && preferredLines.some(({ tag }) => tag === "PreferredStockIncludingAdditionalPaidInCapital")) ||
      preferredLines.length + whollyCommon.length !== equity.length ||
      !whollyCommon.some(({ tag }) => tag === "CommonStockValue") ||
      !whollyCommon.some(({ tag }) => tag === "RetainedEarningsAccumulatedDeficit") ||
      new Set(equity.map(({ tag }) => tag)).size !== equity.length) return null;
  const components = equity.flatMap((line) => {
    const value = factValues(input, accession, source, [line.tag], "USD");
    return value.length === 1 ? [{ ...line, amount: value[0].value * line.sign }] : [];
  });
  if (components.length !== equity.length || components.reduce((sum, { amount }) => sum + amount, 0) !== total.value) return null;
  const preferredAmount = components.filter(({ tag }) => preferredCapital.includes(tag)).reduce((sum, { amount }) => sum + amount, 0);
  if (preferredAmount < 0 || (preferredAmount > 0 && counts.some(({ value }) => value === 0)) ||
      (preferredAmount === 0 && counts.some(({ value }) => value > 0)) || total.value <= preferredAmount) return null;
  return { cik, accession, value: total.value - preferredAmount, basis: "preferred-capital-reconciled-to-components", total,
    preferredAmount, lineEvidence: components } as const;
}

function datedShareLabel(label: string, period: string) {
  const [year, , day] = period.split("-");
  const name = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(period));
  const target = `(?:${name}|${name.slice(0, 3)}\\.?)\\s+${Number(day)},?\\s+${year}`;
  const count = "([1-9]\\d{0,2}(?:,\\d{3}){1,3}|[1-9]\\d{4,11})";
  const wording = "(?:issued and outstanding|outstanding)";
  const arrow = "(?:at|as of|on)";
  const shares = "(?:\\s+shares)?";
  const prior = "[A-Za-z]{3,9}\\.?\\s+\\d{1,2},?\\s+\\d{4}";
  const value = (match: RegExpMatchArray) => Number(match[1].replaceAll(",", ""));
  if (/\brespectively\b/i.test(label)) {
    const pairs = [
      new RegExp(`\\b${wording}\\s*[:–—-]?\\s*${count}${shares}\\s+and\\s+${count}${shares}\\s+${arrow}\\s+${target}\\s+and\\s+${prior},?\\s+respectively\\b`, "ig"),
      new RegExp(`(?:^|[;\\s(])${count}${shares}\\s+and\\s+${count}${shares}\\s+${wording}\\s+${arrow}\\s+${target}\\s+and\\s+${prior},?\\s+respectively\\b`, "ig"),
    ];
    return [...new Set(pairs.flatMap((pattern) => [...label.matchAll(pattern)].map(value)))];
  }
  const direct = [
    new RegExp(`\\b${wording}\\s*[:–—-]?\\s*(?:shares\\s*)?${count}${shares}\\s+${arrow}\\s+${target}\\b`, "ig"),
    new RegExp(`(?:^|[;\\s(])${count}${shares}\\s+${wording}\\s+${arrow}\\s+${target}\\b`, "ig"),
  ];
  return [...new Set(direct.flatMap((pattern) => [...label.matchAll(pattern)]
    .filter((match) => !/\d(?:\s+shares)?(?:\s+and|,)\s*$/i.test(label.slice(0, match.index))).map(value)))];
}

function filedOutstandingAmounts(label: string) {
  const amount = "([1-9]\\d{0,2}(?:,\\d{3}){1,3}|[1-9]\\d{4,11})";
  const terms = [
    new RegExp(`\\boutstanding\\s*[:–—-]?\\s*(?:shares\\s*)?${amount}(?:\\s+shares)?(?:\\s+and\\s+${amount})?`, "ig"),
    new RegExp(`(?:^|[;\\s(])${amount}(?:\\s+and\\s+${amount})?\\s+(?:shares\\s+)?(?:issued and )?outstanding\\b`, "ig"),
  ];
  return [...new Set(terms.flatMap((term) => [...label.matchAll(term)].flatMap((match) =>
    [match[1], match[2]].filter(Boolean).map((value) => Number(value.replaceAll(",", ""))))))];
}

function commonShares(cik: string, accession: string, source: CapitalExtract, input: CompanyFacts) {
  const explicitClassNames = new Set(source.balanceLines.flatMap(({ label }) =>
    [...label.matchAll(/(?:\bclass\s+([A-Z])\s+(?:voting\s+|nonvoting\s+)?common|\bcommon (?:stock|shares)[, -]+class\s+([A-Z])\b)/ig)]
      .map((match) => (match[1] ?? match[2]).toUpperCase())));
  if (explicitClassNames.size > 1) return null;
  const exactOutstanding = factValues(input, accession, source, ["CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding"], "shares");
  const issued = factValues(input, accession, source, ["CommonStockSharesIssued"], "shares");
  const treasury = factValues(input, accession, source, ["TreasuryStockShares"], "shares");
  const dimensional = source.numbers.filter(({ tag, unit, version, commonStockDimension }) => tag === "CommonStockSharesOutstanding" &&
    unit === "shares" && version.startsWith("us-gaap/") && (commonStockDimension === "EquityComponents=CommonStock;" ||
    commonStockDimension === "ClassOfStock=CommonStock;"));
  if (dimensional.length) {
    const shares = new Set(dimensional.map(({ value }) => Number(value)));
    const [value] = shares;
    if (shares.size !== 1 || !Number.isSafeInteger(value) || value <= 0 || exactOutstanding.some((entry) => entry.value !== value) ||
        issued.some((entry) => entry.value < value)) return null;
    return { cik, accession, value, basis: "filed-aggregate-common-stock-member", evidence: dimensional, exactOutstanding, issued, treasury } as const;
  }
  const reconciled = issued.length === 1 && treasury.length === 1 && treasury[0].value >= 0 ? issued[0].value - treasury[0].value : null;
  const face = source.balanceLines.filter(({ tag, label }) => (tag === "CommonStockValue" || tag === "CommonStockSharesIssued") &&
    !/unvested|weighted|diluted|issuable|subject to|restricted stock/i.test(label));
  const explicit = face.flatMap((line) => {
    if (line.tag === "CommonStockSharesIssued" && /\bissued and outstanding\b/i.test(line.label) &&
        !/excluding|except|less|including/i.test(line.label) && issued.length === 1) {
      return [{ shares: issued[0].value, line, relationship: "issued-and-outstanding-tag-label" }];
    }
    const dated = datedShareLabel(line.label, source.period);
    if (dated.length) return dated.map((shares) => ({ shares, line, relationship: "stated-date-and-outstanding-count" }));
    if (line.tag === "CommonStockValue" && reconciled && filedOutstandingAmounts(line.label).includes(reconciled)) {
      return [{ shares: reconciled, line, relationship: "stated-outstanding-count-matches-dated-issued-less-treasury" }];
    }
    return [];
  });
  const sizes = new Set(explicit.map(({ shares }) => shares));
  if (sizes.size === 0 && reconciled != null && reconciled > 0 && exactOutstanding.every(({ value }) => value === reconciled)) {
    const parent = source.balanceLines.filter(({ tag }) => tag === "StockholdersEquity");
    if (parent.length === 1) {
      const commonFace = source.balanceLines.filter(({ report, tag }) => report === parent[0].report &&
        ["CommonStockValue", "CommonStockSharesIssued", "TreasuryStockShares"].includes(tag));
      if (commonFace.filter(({ tag }) => tag === "CommonStockValue").length === 1 &&
          commonFace.filter(({ tag }) => tag === "CommonStockSharesIssued").length === 1 &&
          commonFace.filter(({ tag }) => tag === "TreasuryStockShares").length === 1 &&
          commonFace.every(({ label }) => !/unearned|unallocated|unvested|restricted stock|held in trust|weighted|diluted/i.test(label))) {
        return { cik, accession, value: reconciled, basis: "filed-issued-less-treasury-common-shares", evidence: commonFace,
          exactOutstanding, issued, treasury } as const;
      }
    }
  }
  if (sizes.size !== 1) return null;
  const [value] = sizes;
  if (!(value > 0) || exactOutstanding.some((fact) => fact.value !== value) || issued.some((fact) => fact.value < value)) return null;
  return { cik, accession, value, basis: "filed-fiscal-date-outstanding-label", evidence: explicit, exactOutstanding, issued, treasury } as const;
}

export function bankCapitalProof(cik: string, accession: string, source: CapitalExtract, facts: CompanyFacts) {
  if (String(facts.cik).padStart(10, "0") !== cik) throw new Error(`Wrong capital proof issuer for ${accession}.`);
  return { commonBook: commonBook(cik, accession, source, facts), commonShares: commonShares(cik, accession, source, facts) };
}
