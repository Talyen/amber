import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prospectiveQuarter, readProspectiveCalendar, type ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import { calendarAnniversaryDate, type ResearchCalendar } from "./valuation-research-time.ts";

const research = "research/valuation";
const day = 86_400_000;
type Target = "filed-fundamentals" | "decision-return-calibration" | "executed-portfolio-wealth";
type Registration = {
  schedule: { firstFormationClose: string; firstScheduledEntryClose: string; calendar: string;
    fundamentalHorizonsYears: number[]; primaryPortfolioHorizonYears: number; returnSensitivityHorizonsYears: number[] };
  baselineReview: { minimumMaturedCohortsPerTarget: number; reviewWithinDays: number };
};

function quarterlyIds(first: string, count: number) {
  const match = /^(\d{4})q([1-4])$/.exec(first);
  assert.ok(match && Number.isSafeInteger(count) && count >= 1);
  const start = Number(match[1]) * 4 + Number(match[2]) - 1;
  return Array.from({ length: count }, (_, offset) => {
    const index = start + offset;
    return `${Math.floor(index / 4)}q${index % 4 + 1}`;
  });
}

function later<T extends string>(a: T, b: T): T {
  return a > b ? a : b;
}

export function reviewTiming(calendar: ResearchCalendar, quarters: readonly ProspectiveQuarter[], target: Target, horizon: number,
  minimumMaturedCohorts: number) {
  assert.ok(quarters.length && Number.isSafeInteger(minimumMaturedCohorts) && minimumMaturedCohorts >= quarters.length);
  const portfolio = target === "executed-portfolio-wealth";
  assert.ok(!portfolio || horizon !== 1);
  const windows = quarters.map(({ id, decision, entry }) => {
    const from = portfolio ? entry : decision;
    const entryAnniversary = horizon === 1 ? null : calendarAnniversaryDate(entry.date, horizon);
    const entrySession = entryAnniversary ? calendar.coveredAnniversaryClose(entry.date, horizon) : null;
    const decisionAnniversary = calendarAnniversaryDate(decision.date, horizon);
    const decisionSession = calendar.coveredAnniversaryClose(decision.date, horizon);
    const targetAnniversary = portfolio ? entryAnniversary! : decisionAnniversary;
    const targetSession = portfolio ? entrySession : decisionSession;
    const targetDateLowerBound = targetSession?.date ?? targetAnniversary;
    const decisionLowerBound = decisionSession?.date ?? decisionAnniversary;
    const checkpointDateLowerBound = entryAnniversary ? later(decisionLowerBound, entrySession?.date ?? entryAnniversary) : decisionLowerBound;
    const checkpointClose = horizon === 1 ? decisionSession?.closeAt ?? null
      : decisionSession && entrySession ? later(decisionSession.closeAt, entrySession.closeAt) : null;
    return { quarter: id, startsAt: from.closeAt, targetAnniversary, targetClose: targetSession?.closeAt ?? null,
      targetDateLowerBound, checkpointDateLowerBound, checkpointClose };
  });
  const firstCheckpoint = windows[0];
  const floorCanBePlanned = windows.length === minimumMaturedCohorts;
  const monitoringFloorCheckpoint = floorCanBePlanned ? windows.at(-1)! : null;
  let last = "";
  const optimisticCalendarDisjoint = windows.toSorted((a, b) => a.targetDateLowerBound.localeCompare(b.targetDateLowerBound)).filter((window) => {
    if (window.startsAt.slice(0, 10) <= last) return false;
    last = window.targetDateLowerBound;
    return true;
  });
  const earliestSecondStart = new Date(Date.parse(firstCheckpoint.targetDateLowerBound) + day).toISOString().slice(0, 10);
  return { target, horizon, firstCheckpoint, monitoringFloorCheckpoint,
    calendarDisjointUpperBoundAtFloor: floorCanBePlanned ? optimisticCalendarDisjoint.length : null,
    secondDisjointCheckpointDateLowerBound: calendarAnniversaryDate(earliestSecondStart, horizon) };
}

function read<T>(file: string) {
  const bytes = readFileSync(join(research, file));
  return { data: JSON.parse(bytes.toString("utf8")) as T, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function planTimings() {
  const registration = read<Registration>("prospective-registration.json");
  const calendarRecord = read<Parameters<typeof readProspectiveCalendar>[0]>(registration.data.schedule.calendar);
  const expanded = read<{ firstEligibleQuarter: string }>("prospective-public-largecap-expansion-registration.json");
  const initial = read<{ decisionClose: string; entryClose: string }>("prospective-public-shadow-registration-2026q4.json");
  const calendar = readProspectiveCalendar(calendarRecord.data);
  const { schedule, baselineReview } = registration.data;
  const min = baselineReview.minimumMaturedCohortsPerTarget;
  const first = new Date(schedule.firstFormationClose);
  const firstQuarter = `${first.getUTCFullYear()}q${Math.floor(first.getUTCMonth() / 3) + 1}`;
  const product = quarterlyIds(firstQuarter, min).map((id) => prospectiveQuarter(calendar, id));
  const sixFund = quarterlyIds(expanded.data.firstEligibleQuarter, min).map((id) => prospectiveQuarter(calendar, id));
  const earliest = product[0];
  assert.equal(Date.parse(earliest.decision.closeAt), Date.parse(schedule.firstFormationClose));
  assert.equal(Date.parse(earliest.entry.closeAt), Date.parse(schedule.firstScheduledEntryClose));
  assert.equal(Date.parse(earliest.decision.closeAt), Date.parse(initial.data.decisionClose));
  assert.equal(Date.parse(earliest.entry.closeAt), Date.parse(initial.data.entryClose));

  const horizons = [...schedule.returnSensitivityHorizonsYears, schedule.primaryPortfolioHorizonYears].sort((a, b) => a - b);
  const rows = (quarters: ProspectiveQuarter[]) => [
    ...schedule.fundamentalHorizonsYears.map((years) => reviewTiming(calendar, quarters, "filed-fundamentals", years, min)),
    ...(["decision-return-calibration", "executed-portfolio-wealth"] as const).flatMap((target) =>
      horizons.map((years) => ({ ...reviewTiming(calendar, quarters, target, years, min),
        role: years === schedule.primaryPortfolioHorizonYears ? "primary" : "sensitivity" }))),
  ];
  return { schemaVersion: 1, scope: "Timing of registered prospective review gates.",
    inputPins: { registration: registration.sha256, exchangeCalendar: calendarRecord.sha256,
      initialPublicRegistration: initial.sha256, largeCapExpansion: expanded.sha256 },
    calendarThrough: calendar.through, minimumMaturedCohortsPerTarget: min,
    firstCoverageReviewDeadline: new Date(Date.parse(earliest.decision.closeAt) + baselineReview.reviewWithinDays * day).toISOString(),
    series: [
      { name: "product", assumption: "Each scheduled quarter produces admissible measurements for the same engine comparison.",
        quarters: product, targets: rows(product) },
      { name: "public-four-fund", assumption: "The initial formation is scheduled. Later four-fund formations depend on the fallback.",
        quarters: [earliest], targets: rows([earliest]) },
      { name: "public-six-fund", assumption: "The first four eligible quarters all form with the expanded roster and supply comparable observations.",
        quarters: sixFund, targets: rows(sixFund) },
    ],
    rules: {
      maturity: "A date without an official close is a calendar lower bound. Comparable original filings and verified payoff evidence can arrive later.",
      reportingFloor: "Count matured, comparable cohorts within one frozen comparison and roster definition.",
      disjoint: "Calendar windows describe potential overlap. Repeated issuers and common market regimes can still make the results dependent.",
      promotion: "A reporting floor does not satisfy the independent validation and shadow tolerances for a product change.",
    } };
}

if (import.meta.main) {
  const [output, ...extra] = process.argv.slice(2);
  assert.ok(output && !extra.length, "Supply a new timing receipt path.");
  writeFileSync(output, JSON.stringify(planTimings(), null, 2) + "\n", { flag: "wx" });
}
