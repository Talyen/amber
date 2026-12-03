import { readFileSync } from "node:fs";
import { describeCompanyWindows, shortlistEffects, type CompanyWindow } from "./valuation-research-disjoint.ts";

type PerWindow = Omit<CompanyWindow, "shortlistDifference"> & { shortlist: Parameters<typeof shortlistEffects>[0] };
const panels = JSON.parse(readFileSync(0, "utf8")) as Record<string, PerWindow[]>;
const candidate = "equalBlendCappedAt40Pct";
const development = Object.fromEntries(Object.entries(panels).map(([name, windows]) => {
  const scored = windows.map(({ shortlist, ...window }) => ({
    ...window, shortlistDifference: shortlistEffects(shortlist, candidate),
  }));
  return [name, { ...describeCompanyWindows(scored, scored), dates: scored }];
}));
process.stdout.write(JSON.stringify({
  scope: "Historical development windows. Date ranges that share a market session overlap.",
  candidate, comparison: "Candidate minus control. Lower absolute price error and higher same-size hits favor the candidate.",
  development,
}, null, 2) + "\n");
