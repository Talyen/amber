import { exchangeDate } from "../src/lib/market-price.ts";
import { isDate, ResearchCalendar, type ExchangeSession } from "./valuation-research-time.ts";

type CalendarSource = {
  schemaVersion: 1; timezone: string; from: string; through: string;
  sources: string[]; closed: string[]; earlyCloses: string[];
};

export type ProspectiveQuarter = {
  id: string; decision: ExchangeSession; entry: ExchangeSession;
};

const zone = "America/New_York";
const zoneHour = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", hourCycle: "h23" });
const dayMs = 86_400_000;

export function readProspectiveCalendar(data: CalendarSource) {
  if (data.schemaVersion !== 1 || data.timezone !== zone || !data.sources?.length ||
      !isDate(data.from) || !isDate(data.through) || data.from > data.through ||
      !Array.isArray(data.closed) || !Array.isArray(data.earlyCloses)) {
    throw new Error("The prospective exchange calendar is incomplete.");
  }
  const exceptions = [...data.closed, ...data.earlyCloses];
  const closed = new Set(data.closed);
  const early = new Set(data.earlyCloses);
  if (new Set(exceptions).size !== exceptions.length ||
      exceptions.some((date) => !isDate(date) || date < data.from || date > data.through)) {
    throw new Error("The prospective exchange calendar has invalid session exceptions.");
  }
  const sessions: ExchangeSession[] = [];
  for (let day = Date.parse(data.from); day <= Date.parse(data.through); day += dayMs) {
    const utc = new Date(day);
    const weekday = utc.getUTCDay();
    const date = utc.toISOString().slice(0, 10);
    if (weekday === 0 || weekday === 6 || closed.has(date)) continue;
    const hour = early.has(date) ? 13 : 16;
    const stamp = [4, 5].map((offset) => day + (hour + offset) * 3_600_000)
      .find((candidate) => exchangeDate(candidate) === date && Number(zoneHour.format(candidate)) === hour);
    if (stamp === undefined) throw new Error(`Cannot resolve the New York closing clock for ${date}.`);
    sessions.push({ date, closeAt: new Date(stamp).toISOString() });
  }
  return new ResearchCalendar(sessions, data.from, data.through);
}

export function prospectiveQuarter(calendar: ResearchCalendar, id: string): ProspectiveQuarter {
  const match = /^(\d{4})q([1-4])$/.exec(id);
  if (!match) throw new Error("Use a prospective quarter such as 2026q4.");
  const decision = calendar.quarterClose(Number(match[1]), Number(match[2]) as 1 | 2 | 3 | 4);
  return { id, decision, entry: calendar.nextSession(decision.date) };
}

export function isPreparationTime(quarter: ProspectiveQuarter, now: number) {
  const close = Date.parse(quarter.decision.closeAt);
  return now >= close - 3_600_000 && now < close;
}

export function isClosePreparationTime(quarter: ProspectiveQuarter, now: number) {
  const close = Date.parse(quarter.decision.closeAt);
  return now >= close - 15 * 60_000 && now < close;
}

export function isFreezeTime(quarter: ProspectiveQuarter, now: number) {
  return now >= Date.parse(quarter.decision.closeAt) && now < Date.parse(quarter.entry.closeAt);
}

export function isRegisteredPublicFreezeTime(quarter: ProspectiveQuarter,
  registration: { registeredAt: string; decisionClose: string; entryClose: string }, now: number) {
  const decision = Date.parse(quarter.decision.closeAt);
  const entry = Date.parse(quarter.entry.closeAt);
  return Date.parse(registration.decisionClose) === decision && Date.parse(registration.entryClose) === entry &&
    Date.parse(registration.registeredAt) < decision && now > decision && now < entry;
}

export function isProspectiveQuoteSession(calendar: ResearchCalendar, session: string, firstFormation: string) {
  if (!isDate(session) || session < firstFormation || session < calendar.from || session > calendar.through) return false;
  const [year, month] = session.split("-").map(Number);
  const current = year * 4 + Math.floor((month - 1) / 3);
  return [current, current - 1].some((index) => {
    const year = Math.floor(index / 4);
    const quarter = (index % 4 + 1) as 1 | 2 | 3 | 4;
    const start = new Date(Date.UTC(year, (quarter - 1) * 3, 1)).toISOString().slice(0, 10);
    const end = new Date(Date.UTC(year, quarter * 3, 0)).toISOString().slice(0, 10);
    if (start < calendar.from || end > calendar.through) return false;
    const decision = calendar.quarterClose(year, quarter).date;
    return decision >= firstFormation && (decision === session ||
      decision < session && calendar.nextSession(decision).date === session);
  });
}
