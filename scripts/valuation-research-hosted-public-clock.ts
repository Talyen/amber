import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exchangeDate } from "../src/lib/market-price.ts";
import { prospectiveQuarter, readProspectiveCalendar, type ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";

const day = 86_400_000;
type ScheduledPhase = "prepare" | "decision" | "entry";

export function publicHostedCapturePhase(scope: Pick<ProspectiveQuarter, "decision" | "entry">,
  reviewWithinDays: number, now: number, localMirror = false) {
  const decision = Date.parse(scope.decision.closeAt);
  const entry = Date.parse(scope.entry.closeAt);
  const reviewEnds = decision + reviewWithinDays * day;
  if (exchangeDate(now) === scope.decision.date && now < decision) return "prepare";
  if (now > decision && now < entry) return "decision";
  if (now > entry && now <= reviewEnds) return "entry";
  if (localMirror && now > entry && now > reviewEnds) return "restore";
  // The daily entry cron runs after the latest registered close. Limit this
  // final check to the UTC deadline date so it cannot generate daily failures.
  if (now > reviewEnds && new Date(now).toISOString().slice(0, 10) ===
      new Date(reviewEnds).toISOString().slice(0, 10)) return "closure";
  return null;
}

function quarterIndex(date: string) {
  const [year, month] = date.split("-").map(Number);
  return year * 4 + Math.floor((month - 1) / 3);
}

export function selectScheduledPublicCapture(calendar: ResearchCalendar, firstFormationClose: string,
  reviewWithinDays: number, now: number, phase: ScheduledPhase) {
  assert.ok(Number.isFinite(Date.parse(firstFormationClose)) && Number.isSafeInteger(reviewWithinDays) && reviewWithinDays > 0);
  const today = exchangeDate(now);
  if (today < calendar.from || today > calendar.through) return { quarter: null, status: "waiting-for-exchange-calendar" };
  const first = quarterIndex(exchangeDate(Date.parse(firstFormationClose)));
  const current = quarterIndex(today);
  let incomplete = false;
  for (const index of [current, current - 1]) {
    if (index < first) continue;
    const year = Math.floor(index / 4);
    const quarter = `${year}q${index % 4 + 1}`;
    let scope: ProspectiveQuarter;
    try {
      scope = prospectiveQuarter(calendar, quarter);
    } catch (error) {
      if (!(error instanceof Error) || !/^(Exchange schedule does not cover|No scheduled session through)/.test(error.message)) throw error;
      incomplete = true;
      continue;
    }
    const selected = publicHostedCapturePhase(scope, reviewWithinDays, now);
    if (selected === phase || (phase === "entry" && selected === "closure")) {
      return { quarter, status: "ready", phase: selected, decision: scope.decision, entry: scope.entry };
    }
  }
  return { quarter: null, status: incomplete ? "waiting-for-exchange-calendar" : "outside-capture-window" };
}

if (import.meta.main) {
  const [phase, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && (phase === "prepare" || phase === "decision" || phase === "entry"),
    "Supply prepare, decision, or entry.");
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const policy = JSON.parse(readFileSync("research/valuation/prospective-registration.json", "utf8")) as {
    schedule: { firstFormationClose: string };
    baselineReview: { reviewWithinDays: number };
  };
  console.log(JSON.stringify(selectScheduledPublicCapture(calendar, policy.schedule.firstFormationClose,
    policy.baselineReview.reviewWithinDays, Date.now(), phase)));
}
