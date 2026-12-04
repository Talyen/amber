export function FilingCadenceSelector({ cadence, quarters, onChange }: {
  cadence: "annual" | "quarterly";
  quarters: number;
  onChange: (cadence: "annual" | "quarterly") => void;
}) {
  return (
    <div className="inline-flex rounded-md border border-[var(--border)] bg-[var(--bg)] p-0.5 text-xs">
      <button
        type="button"
        aria-pressed={cadence === "annual"}
        onClick={() => onChange("annual")}
        className={`rounded px-2.5 py-1 font-medium transition-colors cursor-pointer ${
          cadence === "annual"
            ? "bg-[var(--amber-soft)] text-[var(--amber)]"
            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        }`}
      >
        Annual
      </button>
      <button
        type="button"
        aria-pressed={cadence === "quarterly"}
        onClick={() => onChange("quarterly")}
        className={`rounded px-2.5 py-1 font-medium transition-colors cursor-pointer ${
          cadence === "quarterly"
            ? "bg-[var(--amber-soft)] text-[var(--amber)]"
            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        }`}
      >
        Quarterly ({quarters}Q)
      </button>
    </div>
  );
}
