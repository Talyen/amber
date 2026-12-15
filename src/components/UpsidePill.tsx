/** Signed gap between Amber's estimated value and the price, drawn as a borderless tint; small gaps stay plain text. */
export function UpsidePill({ pct, size = "sm" }: { pct: number | null | undefined; size?: "sm" | "lg" }) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) {
    return <span className="text-[var(--text-muted)]">N/A</span>;
  }
  const digits = Math.abs(pct) >= 100 ? 0 : 1;
  const shown = Number(pct.toFixed(digits));
  const tone =
    pct >= 10
      ? "bg-[var(--positive)]/10 text-[var(--positive)]"
      : pct <= -10
        ? "bg-[var(--negative)]/10 text-[var(--negative)]"
        : "text-[var(--text-secondary)]";
  const sizing = size === "lg" ? "px-2.5 py-0.5 text-sm" : "px-2 py-0.5 text-xs";
  return (
    <span className={`font-mono-num inline-flex items-center rounded-md font-semibold ${sizing} ${tone}`}>
      {shown > 0 ? "+" : shown < 0 ? "−" : ""}
      {Math.abs(shown).toFixed(digits)}%
    </span>
  );
}
