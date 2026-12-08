"use client";

import { type CompanyBriefingData, type PillarTone } from "@/lib/insights";

/** Signals the header tiles and verdict sentence do not already state. */
const COVERED_BY_HEADER = new Set(["growth-gap", "buyback-cannibal"]);

function dotClass(tone: PillarTone): string {
  switch (tone) {
    case "positive":
      return "bg-[var(--positive)]";
    case "negative":
      return "bg-[var(--negative)]";
    case "amber":
      return "bg-[var(--amber)]";
    default:
      return "bg-[var(--text-muted)]";
  }
}

export function CompanyBriefing({ briefing }: { briefing: CompanyBriefingData }) {
  const signals = briefing.standouts.filter((item) => !COVERED_BY_HEADER.has(item.id));
  if (signals.length === 0) return null;

  return (
    <section aria-labelledby="key-signals" className="card px-4 py-3.5 sm:px-5">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:gap-5">
        <h2 id="key-signals" className="eyebrow shrink-0 pt-0.5 text-[var(--amber)]">
          What stands out
        </h2>
        <ul className="flex flex-1 flex-wrap items-center gap-x-6 gap-y-2">
          {signals.map((item) => (
            <li key={item.id} className="flex items-center gap-2 text-xs text-[var(--text-primary)]" title={item.detail}>
              <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass(item.tone)}`} />
              <span>{item.title}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
