const DAY_MS = 86_400_000;
const MAX_CLOSE_AGE_DAYS = 7;

export const MIN_QUOTE_COVERAGE = 0.9;

const exchangeDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function exchangeDate(now: number): string {
  const parts = exchangeDateFormat.formatToParts(now);
  const year = parts.find(({ type }) => type === "year")?.value;
  const month = parts.find(({ type }) => type === "month")?.value;
  const day = parts.find(({ type }) => type === "day")?.value;
  return `${year}-${month}-${day}`;
}

export function isFreshPriceDate(date: string | null | undefined, now: number): boolean {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(now)) return false;
  const close = Date.parse(date);
  const today = Date.parse(exchangeDate(now));
  return Number.isFinite(close) && new Date(close).toISOString().slice(0, 10) === date &&
    close <= today && today - close <= MAX_CLOSE_AGE_DAYS * DAY_MS;
}

export function meetsQuoteCoverage(refreshed: number, total: number): boolean {
  return total > 0 && refreshed / total >= MIN_QUOTE_COVERAGE;
}
