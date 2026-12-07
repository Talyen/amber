export function FilingCadenceSelector({ cadence, quarters, onChange }: {
  cadence: "annual" | "quarterly";
  quarters: number;
  onChange: (cadence: "annual" | "quarterly") => void;
}) {
  return (
    <div className="segmented">
      <button type="button" aria-pressed={cadence === "annual"} onClick={() => onChange("annual")}>
        Annual
      </button>
      <button type="button" aria-pressed={cadence === "quarterly"} onClick={() => onChange("quarterly")}>
        Quarterly ({quarters}Q)
      </button>
    </div>
  );
}
