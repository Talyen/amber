export interface ParsedPortfolioCsvResult {
  mode: "weight" | "dollars";
  holdings: Array<{ ticker: string; value: number }>;
  skippedTickers: string[];
  negativeTickers: string[];
  missingAllocationTickers: string[];
  totalRows: number;
}

function parseRows(text: string, delimiter: string, limit = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && ch === delimiter) {
      row.push(field.trim());
      field = "";
    } else if (!inQuotes && (ch === "\n" || ch === "\r")) {
      row.push(field.trim());
      if (row.some(Boolean)) rows.push(row);
      if (rows.length === limit) return rows;
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (inQuotes) throw new Error("CSV has an unclosed quoted field.");
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

function parseNumericCell(
  raw: string | undefined,
  unit: "weight" | "dollars" | "shares"
): number | null {
  if (!raw || (unit !== "weight" && raw.includes("%")) || (unit !== "dollars" && raw.includes("$"))) {
    return null;
  }
  let cleaned = raw
    .trim()
    .replace(/^\((.*)\)$/, "-$1")
    .trim()
    .replace(/^([+-]?)\s*[$%]\s*/, "$1")
    .replace(/[%$]$/, "")
    .trim()
    .replace(/^([+-])\s+/, "$1");
  if ((raw.match(/[$%]/g)?.length ?? 0) > 1) return null;
  if (/^[+-]?\d{1,3}(?:\s\d{3})+(?:[.,]\d+)?$/.test(cleaned)) {
    cleaned = cleaned.replace(/\s/g, "");
  }
  // Commas in quoted CSV or TSV cells can be decimal marks or thousands separators.
  if (/^[+-]?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(cleaned)) {
    cleaned = cleaned.replaceAll(",", "");
  } else if (/^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+),\d+$/.test(cleaned)) {
    cleaned = cleaned.replaceAll(".", "").replace(",", ".");
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function normalizeHeader(cell: string): string {
  return cell.toLowerCase().replace(/[^a-z0-9%]+/g, " ").trim();
}

function findColumnIndex(headers: string[], patterns: RegExp[]): number {
  for (const pattern of patterns) {
    const idx = headers.findIndex((h) => pattern.test(h));
    if (idx >= 0) return idx;
  }
  return -1;
}

const EXACT_SYMBOL_HEADERS = [
  /^(symbol|ticker|security symbol|ticker symbol)$/,
  /^(stock|instrument)$/,
];
const isExactSymbolHeader = (cell: string) => EXACT_SYMBOL_HEADERS.some(pattern => pattern.test(cell));
const SYMBOL_PATTERNS = [...EXACT_SYMBOL_HEADERS, /\b(symbol|ticker)\b/];

const NON_POSITION_VALUES = /\b(?:cost|basis|book|purchase|original|prior|previous|gain|loss|change)\b/;

const VALUE_PATTERNS = [
  /^(current value|market value|position value|total value)$/,
  /\b(current value|market value|position value|total value)\b/,
  /^(equity|value|amount)$/,
  /\bvalue\b/,
];

const UNIT_PRICE = /^(?:(?:current |market |share |last |closing )?price|(?:(?:market |current )?value|price) (?:per )?(?:share|unit))(?: usd)?$/;

const MARKET_VALUE_PERCENT = /^(?:(?:%|percent(?:age)?) (?:of )?(?:(?:total|portfolio) )?market value|(?:(?:(?:market|position|current|total) )?value|portfolio) (?:%|percent(?:age)?))$/;

const PLANNED_ALLOCATION = /\b(?:target|model|benchmark|desired|proposed)\b/;

const WEIGHT_PATTERNS = [
  MARKET_VALUE_PERCENT,
  /^(?:%|percent(?:age)?) of (?:the )?(?:total )?(?:portfolio|acct|account)$/,
  /^(weight|allocation|portfolio weight|weight %|allocation %)$/,
  /\b(weight|allocation|% of account|percent of account)\b/,
];

const NON_POSITION_SHARES = /\b(?:outstanding|float|authorized|issued|traded)\b.*\bshares\b|\bshares\b.*\b(?:outstanding|float|authorized|issued|traded)\b/;

const SHARES_PATTERNS = [
  /^(quantity|shares|qty|units)$/,
  /\b(quantity|shares|qty|units)\b/,
  /^position$/,
];

const SHARE_CLASS_SYMBOL = /^([A-Z]{1,5})[./-]([A-Z])$/i;

function portfolioSymbol(raw: string, knownTickers: ReadonlySet<string>) {
  const symbol = raw.toUpperCase().replace(/^\$/, "").replace(/\*{1,2}$/, "");
  if (knownTickers.has(symbol)) return symbol;
  const shareClass = SHARE_CLASS_SYMBOL.exec(symbol);
  if (!shareClass) return symbol;
  // Prefer the brokerage spelling, then try the other exchange conventions.
  const [, issuer, suffix] = shareClass;
  return [`${issuer}.${suffix}`, `${issuer}-${suffix}`].find(ticker => knownTickers.has(ticker)) ?? symbol;
}

function detectDelimiter(text: string) {
  const candidates = [",", "\t", ";"].map(delimiter => {
    const rows = parseRows(text, delimiter, 12);
    const header = rows.reduce((best, row) => {
      if (row.length < 2) return best;
      const headers = row.map(normalizeHeader);
      if (headers.some(isExactSymbolHeader)) return 2;
      return Math.max(best, Number(findColumnIndex(headers, SYMBOL_PATTERNS) >= 0));
    }, 0);
    const positions = rows.filter(([symbol, amount]) =>
      (/^\$?[A-Z][A-Z0-9.-]{0,9}$/i.test(symbol) || SHARE_CLASS_SYMBOL.test(symbol.replace(/^\$/, ""))) &&
      parseNumericCell(amount, amount?.includes("%") ? "weight" : "dollars") !== null
    ).length;
    const separators = rows.reduce((total, row) => total + row.length - 1, 0);
    return { delimiter, header, positions, separators };
  });
  candidates.sort((a, b) => b.header - a.header || b.positions - a.positions || b.separators - a.separators);
  return candidates[0].delimiter;
}

/** Parses brokerage CSV/TSV positions and combines tax lots in the same unit. */
export function parseBrokerageCsv(
  rawText: string,
  knownTickers: ReadonlySet<string>,
  priceByTicker?: ReadonlyMap<string, number>
): ParsedPortfolioCsvResult {
  const text = rawText.replace(/^\uFEFF/, "");
  const rows = parseRows(text, detectDelimiter(text));
  let headerRow = -1;
  let headerPriority = 0;
  let symbolCol = 0;
  let valueCol = -1;
  let weightCol = -1;
  let sharesCol = -1;
  let priceCol = -1;
  let hasExcludedAllocation = false;

  for (let i = 0; i < Math.min(rows.length, 12); i++) {
    const cells = rows[i].map(normalizeHeader);
    const symbol = findColumnIndex(cells, SYMBOL_PATTERNS);
    if (symbol < 0) continue;

    const actualCells = cells.map(cell => PLANNED_ALLOCATION.test(cell) ? "" : cell);
    const valueHeaders = actualCells.map((cell) => NON_POSITION_VALUES.test(cell) || MARKET_VALUE_PERCENT.test(cell) || UNIT_PRICE.test(cell) ? "" : cell);
    const value = findColumnIndex(valueHeaders, VALUE_PATTERNS);
    const weightHeaders = actualCells.map((cell) => NON_POSITION_VALUES.test(cell) ? "" : cell);
    const weight = findColumnIndex(weightHeaders, WEIGHT_PATTERNS);
    const excludedShares = (cell: string) => NON_POSITION_SHARES.test(cell) ||
      (NON_POSITION_VALUES.test(cell) && findColumnIndex([cell], SHARES_PATTERNS) >= 0);
    const shares = findColumnIndex(actualCells.map(cell => excludedShares(cell) ? "" : cell), SHARES_PATTERNS);
    const price = actualCells.findIndex(cell => UNIT_PRICE.test(cell));
    const hasAllocation = value >= 0 || weight >= 0 || shares >= 0;
    // Prefer a positions table over a report title such as "Portfolio by ticker".
    const priority = hasAllocation ? 3 : isExactSymbolHeader(cells[symbol]) ? 2 : 1;
    if (priority <= headerPriority) continue;
    headerPriority = priority;
    headerRow = i;
    symbolCol = symbol;
    valueCol = value;
    weightCol = weight;
    sharesCol = shares;
    priceCol = price;
    const historicalAllocation = (cell: string) => NON_POSITION_VALUES.test(cell) &&
      (/\b(?:cost|basis|gain|loss)\b/.test(cell) || findColumnIndex([cell], [...WEIGHT_PATTERNS, ...VALUE_PATTERNS]) >= 0);
    hasExcludedAllocation = cells.some(historicalAllocation) || cells.some(excludedShares) || cells.some(cell => PLANNED_ALLOCATION.test(cell) &&
      findColumnIndex([cell], [...WEIGHT_PATTERNS, ...VALUE_PATTERNS, ...SHARES_PATTERNS]) >= 0);
    if (hasAllocation) break;
  }

  // Headerless two-column files use dollars unless the first valid allocation has a percent sign.
  if (headerRow === -1 && rows.some(row => row.length >= 2)) {
    const first = rows.find(([, amount]) =>
      parseNumericCell(amount, amount?.includes("%") ? "weight" : "dollars") !== null
    );
    if (first?.[1].includes("%")) weightCol = 1;
    else valueCol = 1;
  }

  const mode = valueCol >= 0 || (weightCol < 0 && (sharesCol >= 0 || priceCol >= 0)) ? "dollars" : "weight";
  const columnCount = headerRow < 0 ? 2 : rows[headerRow].length;
  const totals = new Map<string, number>();
  const skippedTickers = new Set<string>();
  const negativeTickers = new Set<string>();
  const missingAllocationTickers = new Set<string>();
  let totalRows = 0;

  for (let i = headerRow + 1; i < rows.length; i++) {
    const cells = rows[i];
    const ticker = portfolioSymbol(cells[symbolCol] ?? "", knownTickers);
    if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(ticker) && !SHARE_CLASS_SYMBOL.test(ticker)) continue;
    if (["TOTAL", "CASH", "SPAXX", "FDRXX", "VMFXX"].includes(ticker)) continue;

    totalRows++;
    if (!knownTickers.has(ticker)) {
      skippedTickers.add(ticker);
      continue;
    }

    // An unquoted thousands separator can shift every subsequent column.
    if (cells.length > columnCount && cells.slice(columnCount).some(Boolean)) {
      missingAllocationTickers.add(ticker);
      continue;
    }

    let amount: number | null;
    if (mode === "dollars") {
      amount = parseNumericCell(cells[valueCol], "dollars");
      if (amount === null) {
        const shares = parseNumericCell(cells[sharesCol], "shares");
        const filePrice = parseNumericCell(cells[priceCol], "dollars");
        const price = filePrice !== null && filePrice > 0 ? filePrice : priceByTicker?.get(ticker);
        if (shares !== null && shares <= 0) amount = shares;
        else if (shares !== null && price != null && Number.isFinite(price) && price > 0) amount = shares * price;
      }
    } else {
      amount = weightCol < 0 && !hasExcludedAllocation ? 10 : parseNumericCell(cells[weightCol], "weight");
    }

    if (amount !== null && amount < 0) {
      negativeTickers.add(ticker);
    } else if (amount === null || !Number.isFinite(amount)) {
      missingAllocationTickers.add(ticker);
    } else {
      totals.set(ticker, (totals.get(ticker) ?? 0) + amount);
    }
  }

  return {
    mode,
    holdings: Array.from(totals, ([ticker, total]) => ({ ticker, value: mode === "dollars" ? Number(total.toFixed(2)) : total })),
    skippedTickers: [...skippedTickers],
    negativeTickers: [...negativeTickers],
    missingAllocationTickers: [...missingAllocationTickers],
    totalRows,
  };
}
