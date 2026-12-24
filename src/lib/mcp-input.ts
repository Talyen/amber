const EXCHANGE_PREFIX_RE = /^(?:NASDAQ|NYSE|NYSEARCA|NYSEAMERICAN|AMEX|BATS|US)\s*:\s*/i;
const CORP_SUFFIX_RE = /\b(?:incorporated|inc|corporation|corp|company|co|limited|ltd|plc|holdings|holding|group|technologies|technology|class\s+[a-z])\b/gi;

export function normalizeTickerSymbol(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(EXCHANGE_PREFIX_RE, "")
    .replace(/^\$+/, "")
    .trim()
    .toUpperCase();
}

function normalizeCompanyName(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(CORP_SUFFIX_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveTickerFromIndex(
  raw: unknown,
  entries: readonly { ticker: string; name: string }[]
): string | null {
  const normalized = normalizeTickerSymbol(raw);
  if (!normalized) return null;

  const byTicker = new Map(entries.map((entry) => [entry.ticker.toUpperCase(), entry.ticker]));
  if (byTicker.has(normalized)) return byTicker.get(normalized)!;

  if (normalized.includes(".")) {
    const dashed = normalized.replace(/\./g, "-");
    if (byTicker.has(dashed)) return byTicker.get(dashed)!;
  } else if (normalized.includes("-")) {
    const dotted = normalized.replace(/-/g, ".");
    if (byTicker.has(dotted)) return byTicker.get(dotted)!;
  }

  if (typeof raw !== "string") return null;
  const queryName = normalizeCompanyName(raw);
  if (queryName.length < 2) return null;

  const exactMatches = entries.filter((entry) => normalizeCompanyName(entry.name) === queryName);
  if (exactMatches.length === 1) return exactMatches[0].ticker;

  if (queryName.length >= 4) {
    const prefixMatches = entries.filter((entry) => {
      const candidate = normalizeCompanyName(entry.name);
      return candidate.startsWith(`${queryName} `) || candidate === queryName;
    });
    if (prefixMatches.length === 1) return prefixMatches[0].ticker;
  }

  return null;
}

export function parseTickerListInput(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    const items: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") return null;
      const trimmed = item.trim();
      if (!trimmed) return null;
      items.push(trimmed);
    }
    return items;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const parts = trimmed
      .split(/\s*(?:,|;|\/|\bvs\.?\b|\band\b)\s*/i)
      .map((part) => part.trim())
      .filter(Boolean);
    return parts;
  }
  return null;
}

export function parseWholeNumberArg(
  raw: unknown,
  fallback: number,
  min: number,
  max: number
): number | null {
  if (raw === undefined) return fallback;
  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) {
    value = Number(raw.trim());
  } else {
    return null;
  }
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}
