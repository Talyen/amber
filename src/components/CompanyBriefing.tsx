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
    <section aria-labelledby="key-signals">
      <h2 id="key-signals" className="text-base font-semibold text-[var(--text-primary)]">
        What stands out
      </h2>
      <ul className="mt-3 divide-y divide-[var(--border)] border-y border-[var(--border)]">
        {signals.map((item) => (
          <li key={item.id} className="flex items-start gap-3 py-3" title={item.detail}>
            <span aria-hidden="true" className={`mt-2 h-1.5 w-1.5 shrink-0 rounded-full ${dotClass(item.tone)}`} />
            <span className="text-sm text-[var(--text-primary)]">{item.title}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
