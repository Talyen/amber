import type { ReactNode } from "react";

/** Renders a formatted value, receding to muted text when it is missing so "N/A" never reads like data. */
export function Quiet({ children }: { children: ReactNode }) {
  if (children === "N/A" || children === "Unavailable") {
    return <span className="font-normal text-[var(--text-muted)]">{children}</span>;
  }
  return <>{children}</>;
}
