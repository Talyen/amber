/** Outcome-blind readiness and collection gate. This command never reads outcome data. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const bytes = (path: string) => readFileSync(resolve(root, path));
const parsed = (data: Buffer) => JSON.parse(data.toString("utf8"));
const encode = (value: unknown) => JSON.stringify(value) + "\n";
const day = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (value: unknown): value is string => typeof value === "string" && day.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const validHash = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
type Reservation = { from: string; through: string; digest: string; status?: string };
type History = { reservations: Record<string, Reservation> };
type Ledger = { reservations: Record<string, Reservation> };
type Calendar = { from: string; through: string; closed: string[]; earlyCloses: string[] };
type Stock = { issuerId: string; securityId: string; marketCap: number; formationClose: number };
type Forecast = { formation: string; formationSha256: string; forecastedAt: string; horizons: number[]; roster: Stock[];
  variants: { growthOffsetPp: number; marginOffsetPp: number; estimates: (number | null)[][] }[];
  marketAnchoredEstimates: (number | null)[][] };

const overlap = (a: Reservation, b: { from: string; through: string }) => a.from <= b.through && b.from <= a.through;
function checkReservation(r: Reservation) {
  assert.ok(r && isDate(r.from) && isDate(r.through) && r.from <= r.through && validHash(r.digest), "Invalid reservation metadata.");
  assert.ok(r.status === undefined || ["sealed", "spent", "claimed-unresolved"].includes(r.status), "Unknown reservation status.");
}

/** Mirrors the backtest's historical-ledger merge and protects any additional active reservation. */
export function custody(history: History, ledger: Ledger, window: { from: string; through: string }) {
  assert.ok(history?.reservations && ledger?.reservations && typeof ledger.reservations === "object" && !Array.isArray(ledger.reservations), "Missing authoritative reservation metadata.");
  assert.ok(isDate(window.from) && isDate(window.through) && window.from <= window.through);
  const sets: Record<string, Reservation> = { ...ledger.reservations };
  for (const [name, prior] of Object.entries(history.reservations)) {
    checkReservation(prior);
    const current = sets[name];
    if (current) {
      checkReservation(current);
      assert.ok(current.from === prior.from && current.through === prior.through && current.digest === prior.digest,
        `Conflicting historical reservation: ${name}`);
    }
    sets[name] = { ...current, ...prior };
  }
  for (const value of Object.values(sets)) checkReservation(value);
  return Object.entries(sets).filter(([, r]) => r.status !== "spent" && overlap(r, window)).map(([name]) => name).sort();
}

/** Fixed exchange schedule coverage and first regular session on or after the calendar anniversary. */
export function maturity(calendar: Calendar, formation: string, expected: string, expectedClose: string) {
  assert.ok(isDate(formation) && isDate(expected) && isDate(calendar.from) && isDate(calendar.through));
  assert.ok(Array.isArray(calendar.closed) && Array.isArray(calendar.earlyCloses) && calendar.closed.every(isDate) && calendar.earlyCloses.every(isDate));
  const start = new Date(`${formation}T00:00:00Z`); start.setUTCFullYear(start.getUTCFullYear() + 7);
  for (let n = 0; n < 8; n++, start.setUTCDate(start.getUTCDate() + 1)) {
    const date = start.toISOString().slice(0, 10);
    assert.ok(date >= calendar.from && date <= calendar.through, "Exchange calendar does not cover maturity.");
    if (start.getUTCDay() === 0 || start.getUTCDay() === 6 || calendar.closed.includes(date)) continue;
    assert.equal(date, expected, "Maturity is not the first scheduled session on or after anniversary.");
    assert.ok(!calendar.earlyCloses.includes(date), "Maturity is an early close; register its actual clock.");
    assert.equal(expectedClose, `${date}T20:00:00.000Z`, "Unexpected registered June regular-session close.");
    return date;
  }
  throw new Error("No scheduled maturity session within one week.");
}

export function collectionGate(now: Date, close: string, conflicts: string[] | null) {
  assert.ok(Number.isFinite(now.getTime()) && Number.isFinite(Date.parse(close)));
  return { allowed: now.getTime() >= Date.parse(close) && conflicts !== null && conflicts.length === 0,
    reasons: [...(now.getTime() < Date.parse(close) ? ["maturity-close-not-reached"] : []),
      ...(conflicts === null ? ["current-authoritative-ledger-not-checked"] : conflicts.map((name) => `active-reservation:${name}`))] };
}

export function readiness(forecastBytes: Buffer, ledgerBytes: Buffer | null, now: Date) {
  const registrationBytes = bytes("research/valuation/fair-value-seven-year-registration.json");
  const r = parsed(registrationBytes);
  assert.equal(r.schemaVersion, 1); assert.equal(r.formation, "2020-06-30");
  assert.deepEqual(r.fixedAnnualPriceGrowthBps, [0, 400, 800]);
  assert.equal(r.forecastSpecificationSha256, "0192b4253b84c3a7bc07abf13e9ef92c78bea767e67a446235e8354e8416caa1");
  assert.equal(r.expectedMaturitySession, "2027-06-30");
  const historyBytes = bytes("research/valuation/history.json"); assert.equal(hash(historyBytes), r.historySha256, "History changed; review custody before continuing.");
  const calendarBytes = bytes("research/valuation/prospective-calendar.json"); assert.equal(hash(calendarBytes), r.calendarSha256, "Exchange calendar changed; review maturity before continuing.");
  const rosterBytes = bytes("research/valuation/pilots/spy-2020q2/roster.json"); assert.equal(hash(rosterBytes), r.formationRosterSha256);
  const pilotBytes = bytes("research/valuation/pilots/spy-2020q2/registration.json"); assert.equal(hash(pilotBytes), r.formationRegistrationSha256);
  const actionBytes = bytes("research/valuation/pilots/spy-2020q2/final-control-wealth-receipt.json"); assert.equal(hash(actionBytes), r.priorActionReceiptSha256);
  assert.equal(parsed(actionBytes).archives?.evidence?.objectSha256, r.priorActionObjectSha256, "Prior action object pin changed.");
  assert.equal(r.priorActionThrough, "2025-06-30");
  maturity(parsed(calendarBytes), r.formation, r.expectedMaturitySession, r.expectedMaturityCloseUtc);
  const compressed = forecastBytes[0] === 0x1f && forecastBytes[1] === 0x8b;
  if (compressed) assert.equal(hash(forecastBytes), r.forecastArchiveSha256, "Unexpected forecast archive.");
  const rawForecast = compressed ? gunzipSync(forecastBytes, { maxOutputLength: 10_000_000 }) : forecastBytes;
  assert.equal(hash(rawForecast), r.forecastRawSha256, "Unexpected original forecast file.");
  const forecast = parsed(rawForecast) as Forecast; const { forecastedAt, ...specification } = forecast;
  assert.ok(Number.isFinite(Date.parse(forecastedAt)) && Date.parse(forecastedAt) <= now.getTime(), "Forecast timestamp must be valid and not in the future.");
  assert.equal(hash(encode(specification)), r.forecastSpecificationSha256, "Frozen forecast changed.");
  assert.equal(forecast.formation.slice(0, 10), r.formation); assert.equal(forecast.formationSha256, r.formationManifestSha256);
  assert.deepEqual(forecast.horizons, [3, 5, 7]);
  const originals = parsed(rosterBytes); assert.equal(originals.period, r.formation); assert.equal(originals.originalHoldings, originals.rows.length);
  const securities = new Set(originals.rows.map((row: { securityId: string }) => row.securityId));
  assert.equal(securities.size, originals.rows.length);
  assert.ok(Array.isArray(forecast.roster) && forecast.roster.length > 0);
  const issuers = new Set<string>(); const selected = new Set<string>();
  for (const item of forecast.roster) {
    assert.ok(item.issuerId && item.securityId && securities.has(item.securityId) && !issuers.has(item.issuerId) && !selected.has(item.securityId));
    assert.ok(Number.isFinite(item.marketCap) && item.marketCap >= 10_000_000_000 && Number.isFinite(item.formationClose) && item.formationClose > 0);
    issuers.add(item.issuerId); selected.add(item.securityId);
  }
  const base = forecast.variants.filter((v) => v.growthOffsetPp === 0 && v.marginOffsetPp === 0);
  assert.equal(base.length, 1); assert.equal(base[0].estimates.length, forecast.roster.length);
  assert.equal(forecast.marketAnchoredEstimates.length, forecast.roster.length);
  const hasYear7 = (v: (number | null)[]) => Array.isArray(v) && v.length === 3 && typeof v[2] === "number" && Number.isFinite(v[2]) && v[2] >= 0;
  const cohort = (rows: Stock[]) => ({ issuers: rows.length, formationCapUsd: rows.reduce((sum, row) => sum + row.marketCap, 0),
    withBothYear7Forecasts: rows.filter((row) => { const i = forecast.roster.indexOf(row); return hasYear7(base[0].estimates[i]) && hasYear7(forecast.marketAnchoredEstimates[i]); }).length });
  const conflicts = ledgerBytes ? custody(parsed(historyBytes), parsed(ledgerBytes), { from: r.formation, through: r.expectedMaturitySession }) : null;
  return { schemaVersion: 1, role: "development-seven-year-outcome-blind-readiness", checkedAt: now.toISOString(),
    registrationSha256: hash(registrationBytes), forecastSpecificationSha256: r.forecastSpecificationSha256,
    forecastRawSha256: hash(rawForecast), forecastArchiveSha256: r.forecastArchiveSha256,
    ledgerSha256: ledgerBytes ? hash(ledgerBytes) : null, formation: r.formation, plannedMaturity: r.expectedMaturitySession,
    calendarVerified: true, baseInputsReady: true, all: cohort(forecast.roster), atLeast100B: cohort(forecast.roster.filter((x) => x.marketCap >= 100_000_000_000)),
    collection: collectionGate(now, r.expectedMaturityCloseUtc, conflicts), scoringAuthorized: false,
    scoringBlocker: "No terminal source or action evidence is read or qualified by this readiness command.",
    limitation: "Development only. The caller must configure the authoritative store correctly; this command cannot independently authenticate that configuration." };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [forecast, option, ledger, ...extra] = process.argv.slice(2);
  assert.ok(forecast && !extra.length && (option === undefined || option === "--ledger" && ledger), "Supply FORECAST [--ledger AUTHORITATIVE_LEDGER].");
  if (ledger) {
    const authoritativeStore = process.env.AMBER_RESEARCH_AUTHORITATIVE_STORE;
    assert.ok(authoritativeStore, "Set AMBER_RESEARCH_AUTHORITATIVE_STORE to the current research ledger store.");
    assert.equal(realpathSync(ledger), realpathSync(resolve(authoritativeStore, "ledger.json")), "Ledger is not in the configured authoritative store.");
  }
  const safeRead = (path: string) => {
    const actual = realpathSync(path);
    assert.ok(!actual.split(/[\\/]+/).includes("holdouts"), "Holdout paths are forbidden.");
    return readFileSync(actual);
  };
  console.log(JSON.stringify(readiness(safeRead(forecast), ledger ? safeRead(ledger) : null, new Date()), null, 2));
}
