"use client";

import { useSyncExternalStore } from "react";

const subscribeToHydration = () => () => {};

export function FilingCadenceSelector({ cadence, quarters, onChange }: {
  cadence: "annual" | "quarterly";
  quarters: number;
  onChange: (cadence: "annual" | "quarterly") => void;
}) {
  const interactive = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  return (
    <div className="segmented">
      <button type="button" disabled={!interactive} aria-pressed={cadence === "annual"} onClick={() => onChange("annual")}>
        Annual
      </button>
      <button type="button" disabled={!interactive} aria-pressed={cadence === "quarterly"} onClick={() => onChange("quarterly")}>
        Quarterly ({quarters}Q)
      </button>
    </div>
  );
}
