import { shortDate } from "@/lib/display-date";

/**
 * A short date that hydrates safely on cached pages. The year appears only outside the current year,
 * so a page cached before January 1 keeps its server text instead of raising a hydration error.
 */
export function ShortDate({ iso }: { iso: string | null | undefined }) {
  return <span suppressHydrationWarning>{shortDate(iso)}</span>;
}
