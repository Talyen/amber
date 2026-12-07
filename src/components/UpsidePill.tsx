/** Signed gap between Amber's estimated value and the price, drawn as a quiet tinted pill. */
export function UpsidePill({ pct, size = "sm" }: { pct: number | null | undefined; size?: "sm" | "lg" }) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) {
    return <span className="text-[var(--text-muted)]">—</span>;
  }
  const digits = Math.abs(pct) >= 100 ? 0 : 1;
  const shown = Number(pct.toFixed(digits));
  const tone =
    pct >= 10
      ? "bg-[var(--positive)]/12 text-[var(--positive)]"
      : pct <= -10
        ? "bg-[var(--negative)]/12 text-[var(--negative)]"
        : "bg-[var(--surface-subtle)] text-[var(--text-secondary)]";
  const sizing = size === "lg" ? "px-2.5 py-1 text-sm" : "px-2 py-0.5 text-xs";
  return (
    <span className={`font-mono-num inline-flex items-center rounded-full font-semibold ${sizing} ${tone}`}>
      {shown > 0 ? "+" : shown < 0 ? "−" : ""}
      {Math.abs(shown).toFixed(digits)}%
    </span>
  );
}
