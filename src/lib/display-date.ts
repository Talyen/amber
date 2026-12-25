const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-04" → "Dec 4" (or "Dec 4, 2025" outside the current UTC year, so server and browser agree). Unparseable input is returned unchanged. */
export function shortDate(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  const [, y, mo, d] = m;
  const date = new Date(`${m[0]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.getUTCDate() !== Number(d)) return iso;
  const label = `${MONTHS[Number(mo) - 1]} ${Number(d)}`;
  return Number(y) === now.getUTCFullYear() ? label : `${label}, ${y}`;
}

/** Drops a trailing "(YYYY-MM-DD)" that repeats the filing date shown beside a headline. */
export function withoutTrailingDate(text: string): string {
  return text.replace(/\s*\(\d{4}-\d{2}-\d{2}\)\s*$/, "");
}
