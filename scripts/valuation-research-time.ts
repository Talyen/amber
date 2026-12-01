import { exchangeDate } from "../src/lib/market-price.ts";

export type ExchangeSession = { date: string; closeAt: string };

// A schedule contains every session in its declared inclusive date range.
// Callers supply a dated exchange schedule so exceptions are part of the record.
export class ResearchCalendar {
  readonly #sessions: ReadonlyArray<ExchangeSession>;
  readonly from: string;
  readonly through: string;

  constructor(sessions: ReadonlyArray<ExchangeSession>, from: string, through: string) {
    if (!isDate(from) || !isDate(through) || from > through || !sessions.length) {
      throw new Error("An inclusive exchange schedule is required.");
    }
    for (const [index, session] of sessions.entries()) {
      const close = instant(session.closeAt);
      if (!isDate(session.date) || session.date < from || session.date > through ||
          (index > 0 && sessions[index - 1].date >= session.date) ||
          close === null || exchangeDate(close) !== session.date) {
        throw new Error(`Invalid or duplicated exchange session: ${session.date}`);
      }
    }
    this.#sessions = sessions.map((session) => ({ ...session }));
    this.from = from;
    this.through = through;
  }

  quarterClose(year: number, quarter: 1 | 2 | 3 | 4): ExchangeSession {
    const start = new Date(Date.UTC(year, (quarter - 1) * 3, 1)).toISOString().slice(0, 10);
    const end = new Date(Date.UTC(year, quarter * 3, 0)).toISOString().slice(0, 10);
    this.#requireCoverage(start, end);
    const session = this.#sessions.findLast(({ date }) => date >= start && date <= end);
    if (!session) throw new Error(`No exchange session in ${year} Q${quarter}`);
    return { ...session };
  }

  nextSession(date: string): ExchangeSession {
    return this.#firstSession(date, false);
  }

  session(date: string): ExchangeSession {
    this.#requireCoverage(date, date);
    const found = this.#sessions.find((row) => row.date === date);
    if (!found) throw new Error(`No scheduled session on ${date}.`);
    return { ...found };
  }

  sessionsBetween(from: string, through: string): ExchangeSession[] {
    this.#requireCoverage(from, through);
    return this.#sessions.filter(({ date }) => date >= from && date <= through).map((session) => ({ ...session }));
  }

  anniversaryClose(date: string, years: number): ExchangeSession {
    return this.#firstSession(calendarAnniversaryDate(date, years), true);
  }

  coveredAnniversaryClose(date: string, years: number): ExchangeSession | null {
    const anniversary = calendarAnniversaryDate(date, years);
    if (anniversary < this.from || anniversary > this.through) return null;
    const session = this.#sessions.find((row) => row.date >= anniversary);
    return session ? { ...session } : null;
  }

  #firstSession(date: string, inclusive: boolean) {
    this.#requireCoverage(date, date);
    const session = this.#sessions.find((row) => inclusive ? row.date >= date : row.date > date);
    if (!session) throw new Error(`No scheduled session through ${this.through} for ${date}`);
    return { ...session };
  }

  #requireCoverage(from: string, through: string) {
    if (!isDate(from) || !isDate(through) || from < this.from || through > this.through) {
      throw new Error(`Exchange schedule does not cover ${from} through ${through}`);
    }
  }
}

export function calendarAnniversaryDate(date: string, years: number): string {
  if (!isDate(date) || !Number.isInteger(years) || years < 1) throw new Error("Invalid anniversary.");
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)!;
  const [, y, m, d] = match;
  const anniversaryYear = Number(y) + years;
  const endOfMonth = new Date(Date.UTC(anniversaryYear, Number(m), 0)).getUTCDate();
  return `${anniversaryYear}-${m}-${String(Math.min(Number(d), endOfMonth)).padStart(2, "0")}`;
}

export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function instant(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !isDate(value.slice(0, 10))) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface PublicFiling {
  accession: string;
  acceptedAt?: string;
  publishedAt?: string;
}

export function filingAvailableAt(filing: PublicFiling, decision: ExchangeSession): boolean {
  // Filing availability cannot precede acceptance, and publication can lag it.
  const dates = [filing.acceptedAt, filing.publishedAt].filter((value): value is string => value !== undefined);
  const close = instant(decision.closeAt);
  if (close === null || !dates.length) return false;
  return dates.every((date) => {
    if (isDate(date)) return date < decision.date;
    const time = instant(date);
    return time !== null && time < close;
  });
}

export function asFiled<T extends { accn: string; start?: string; end: string }>(
  facts: ReadonlyArray<T>,
  filings: ReadonlyMap<string, PublicFiling>,
  decision: ExchangeSession,
): T[] {
  return facts.filter((fact) => {
    const filing = filings.get(fact.accn);
    return filing !== undefined && filing.accession === fact.accn && isDate(fact.end) && fact.end <= decision.date &&
      (fact.start === undefined || (isDate(fact.start) && fact.start <= fact.end)) && filingAvailableAt(filing, decision);
  });
}
