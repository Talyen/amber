import type { ExchangeSession, ResearchCalendar } from "./valuation-research-time.ts";
import type { VerifiedQuote } from "./valuation-research-wealth.ts";

export type BenchmarkTrack = { id: string; source: string; convention: "total-return-index"; levels: VerifiedQuote[] };

export type BenchmarkInputs = {
  schemaVersion: 1;
  id: string;
  currency: "USD";
  closeBasis: "nominal-regular-session-close";
  cashBasis: "post-split-share";
  closeSource: string;
  actionSource: string;
  closeSourceSha256s: string[];
  actionSourceSha256s: string[];
  actionCoverage: { from: string; through: string };
  closes: { session: string; close: number }[];
  actions: { session: string; cashPerShare?: number; newPerOld?: number }[];
};

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const identified = (value: unknown): value is string => typeof value === "string" && !!value.trim();

function validateBenchmark(input: BenchmarkInputs, sessions: readonly ExchangeSession[],
  originalSources: ReadonlySet<string>) {
  const first = sessions[0]?.date;
  const last = sessions.at(-1)?.date;
  if (!input || input.schemaVersion !== 1 || !identified(input.id) || input.currency !== "USD" ||
      input.closeBasis !== "nominal-regular-session-close" || input.cashBasis !== "post-split-share" ||
      !identified(input.closeSource) || !identified(input.actionSource) || !first || !last ||
      input.actionCoverage?.from !== first || input.actionCoverage?.through !== last ||
      !Array.isArray(input.closes) || !Array.isArray(input.actions)) {
    throw new Error("Benchmark inputs need nominal USD closes and corporate-action coverage for the registered holding window.");
  }
  for (const digests of [input.closeSourceSha256s, input.actionSourceSha256s]) {
    if (!Array.isArray(digests) || !digests.length || new Set(digests).size !== digests.length ||
        digests.some((digest) => !originalSources.has(digest))) {
      throw new Error(`Benchmark source records are missing or unpinned: ${input.id}.`);
    }
  }
  if (input.closes.length !== sessions.length ||
      input.closes.some((row, index) => row?.session !== sessions[index].date || !positive(row.close))) {
    throw new Error(`Benchmark closes must cover each registered session exactly once: ${input.id}.`);
  }
  const tradingDates = new Set(sessions.map(({ date }) => date));
  const actionBySession = new Map<string, BenchmarkInputs["actions"][number]>();
  for (const action of input.actions) {
    if (!tradingDates.has(action?.session) || actionBySession.has(action.session) ||
        action.cashPerShare === undefined && action.newPerOld === undefined ||
        action.cashPerShare !== undefined && !positive(action.cashPerShare) ||
        action.newPerOld !== undefined && (!positive(action.newPerOld) || action.newPerOld === 1)) {
      throw new Error(`Invalid or repeated benchmark action session: ${input.id}/${action?.session}.`);
    }
    actionBySession.set(action.session, action);
  }
  return actionBySession;
}

export function reconstructBenchmark(input: BenchmarkInputs, sessions: readonly ExchangeSession[],
  originalSources: ReadonlySet<string>) {
  const actionBySession = validateBenchmark(input, sessions, originalSources);
  const first = sessions[0].date;
  const last = sessions.at(-1)!.date;
  const source = `${input.closeSource.trim()}; ${input.actionSource.trim()}`;
  let units = 1 / input.closes[0].close;
  const levels = input.closes.map(({ session, close }, index) => {
    const action = actionBySession.get(session);
    // The index begins at the formation close, after that session's actions.
    if (index > 0 && action) {
      units *= action.newPerOld ?? 1;
      units *= 1 + (action.cashPerShare ?? 0) / close;
    }
    const level = index > 0 ? units * close : 1;
    if (!positive(level)) throw new Error(`Invalid reconstructed benchmark level: ${input.id}/${session}.`);
    return { session, close: level, source };
  });
  const track: BenchmarkTrack = { id: input.id, source, convention: "total-return-index", levels };
  return {
    track,
    coverage: { id: input.id, from: first, through: last, sessions: levels.length,
      distributions: input.actions.filter(({ cashPerShare }) => cashPerShare !== undefined).length,
      splits: input.actions.filter(({ newPerOld }) => newPerOld !== undefined).length },
  };
}

export function reconstructBenchmarkWindows(inputs: readonly BenchmarkInputs[], calendar: ResearchCalendar,
  from: string, through: string, observedAt: number, originalSources: ReadonlySet<string>) {
  const first = inputs[0];
  if (!first) throw new Error("A benchmark reconstruction requires at least one input window.");
  const expected = calendar.sessionsBetween(from, through);
  if (inputs.length === 1 && first.actionCoverage?.from === from && first.actionCoverage.through === through) {
    if (Date.parse(expected.at(-1)!.closeAt) > observedAt) throw new Error("A benchmark input goes past its observation time.");
    return reconstructBenchmark(first, expected, originalSources);
  }
  const bySession = new Map<string, { close: number; action?: BenchmarkInputs["actions"][number] }>();
  for (const input of inputs) {
    if (input.id !== first.id || !input.actionCoverage) throw new Error("Benchmark windows must name the same fund.");
    const { from: start, through: end } = input.actionCoverage;
    if (end < from || start > through) throw new Error(`Benchmark window does not intersect the requested period: ${input.id}.`);
    const sessions = calendar.sessionsBetween(start, end);
    if (Date.parse(calendar.session(end).closeAt) > observedAt) throw new Error("A benchmark input goes past its observation time.");
    const actions = validateBenchmark(input, sessions, originalSources);
    for (const { session, close } of input.closes) {
      const action = actions.get(session);
      const previous = bySession.get(session);
      if (previous && (previous.close !== close || previous.action?.cashPerShare !== action?.cashPerShare ||
          previous.action?.newPerOld !== action?.newPerOld)) {
        throw new Error(`Overlapping benchmark windows disagree: ${input.id}/${session}.`);
      }
      bySession.set(session, { close, action });
    }
  }
  const closes = [];
  const actions = [];
  for (const { date: session } of expected) {
    const row = bySession.get(session);
    if (!row) throw new Error(`Benchmark windows omit a registered session: ${first.id}/${session}.`);
    closes.push({ session, close: row.close });
    if (row.action) actions.push(row.action);
  }
  return reconstructBenchmark({ ...first, actionCoverage: { from, through }, closes, actions,
    closeSource: [...new Set(inputs.map(({ closeSource }) => closeSource))].sort().join(" / "),
    actionSource: [...new Set(inputs.map(({ actionSource }) => actionSource))].sort().join(" / "),
    closeSourceSha256s: [...new Set(inputs.flatMap(({ closeSourceSha256s }) => closeSourceSha256s))].sort(),
    actionSourceSha256s: [...new Set(inputs.flatMap(({ actionSourceSha256s }) => actionSourceSha256s))].sort(),
  }, expected, originalSources);
}
