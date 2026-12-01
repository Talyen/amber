import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { replayProspectiveFundSources } from "./valuation-research-prospective-fund-sources.ts";
import { publicNeutralRankingFile, publicNeutralRankingPolicy } from "./valuation-research-public-neutral-rankings.ts";

const firstQuarter = "2026q4";
const primaryFile = "research/valuation/prospective-public-shadow-registration-2026q4.json";
const firstRosterFile = "research/valuation/prospective-universe-screen-2026q4.json";
const baseFile = "research/valuation/prospective-registration.json";
export const publicShadowQuarterRegistrationFile = "quarter-registration.json";

type Calendar = ReturnType<typeof readProspectiveCalendar>;
type FundReceipt = Awaited<ReturnType<typeof replayProspectiveFundSources>>["receipt"];
type Primary = {
  schemaVersion: number; scope: string; quarter?: string; registeredAt: string; decisionClose: string; entryClose: string;
  baseRegistrationSha256: string; fundRosterReceiptSha256: string;
  comparison: { minimumDistinctPairedIssuers: number; selectionFraction: number; grouping: string[] };
};
type Neutral = { registeredAt: string; baseShadowRegistrationSha256: string };
type Bundle = { schemaVersion: 1; primary: Primary; neutral: Neutral; fundReceipt: FundReceipt };

const parse = <T>(bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as T;

export function loadPublicShadowRegistration(calendar: Calendar, archive?: string) {
  const path = archive ? join(archive, publicShadowQuarterRegistrationFile) : null;
  const bundle = path && existsSync(path) ? parse<Bundle>(readFileSync(path)) : null;
  const primaryBytes = bundle ? Buffer.from(encode(bundle.primary)) : readFileSync(primaryFile);
  const rosterBytes = bundle ? Buffer.from(JSON.stringify(bundle.fundReceipt, null, 2) + "\n") : readFileSync(firstRosterFile);
  const registration = parse<Primary>(primaryBytes);
  const roster = parse<{ funds: unknown[]; largeCap?: FundReceipt["largeCap"] }>(rosterBytes);
  assert.equal(registration.schemaVersion, 1);
  assert.equal(registration.baseRegistrationSha256, sha256(readFileSync(baseFile)));
  assert.equal(registration.fundRosterReceiptSha256, sha256(rosterBytes));
  const quarter = registration.quarter ?? firstQuarter;
  const decision = bundle ? prospectiveQuarter(calendar, quarter).decision :
    calendar.session(exchangeDate(Date.parse(registration.decisionClose)));
  const entry = calendar.nextSession(decision.date);
  assert.equal(Date.parse(registration.decisionClose), Date.parse(decision.closeAt));
  assert.equal(Date.parse(registration.entryClose), Date.parse(entry.closeAt));
  assert.ok(Date.parse(registration.registeredAt) < Date.parse(decision.closeAt));
  if (bundle) {
    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.fundReceipt.mode, "collect");
    assert.equal(bundle.fundReceipt.quarter, registration.quarter);
    assert.equal(Date.parse(bundle.fundReceipt.decisionClose), Date.parse(decision.closeAt));
    assert.ok(Date.parse(bundle.fundReceipt.observedAt) <= Date.parse(registration.registeredAt));
    const fundTickers = bundle.fundReceipt.funds.map(({ ticker }) => ticker);
    assert.deepEqual(fundTickers, ["IJR", "SPSM", "IJH", "MDY",
      ...(roster.largeCap?.status === "included" ? ["SPY", "IVV"] : [])]);
    const first = parse<Primary>(readFileSync(primaryFile));
    assert.deepEqual(registration, quarterlyPrimary(first, bundle.fundReceipt, entry.closeAt, registration.registeredAt, sha256(rosterBytes)));
    const neutral = quarterlyNeutral(parse<Neutral>(readFileSync(publicNeutralRankingFile)), primaryBytes, registration.registeredAt);
    assert.deepEqual(bundle.neutral, neutral);
  }
  const neutralPolicy = () => publicNeutralRankingPolicy(bundle ? Buffer.from(encode(bundle.neutral)) :
    readFileSync(publicNeutralRankingFile), primaryBytes, decision.closeAt);
  return { registration, primaryBytes, roster, quarterly: bundle !== null, quarter, decision, entry, neutralPolicy };
}

function quarterlyPrimary(template: Primary, receipt: FundReceipt, entryClose: string, registeredAt: string, fundRosterReceiptSha256: string) {
  return {
    ...template, quarter: receipt.quarter, registeredAt, decisionClose: receipt.decisionClose, entryClose, fundRosterReceiptSha256,
    scope: "Quarterly expanded public-source operating-company shadow comparison for Amber valuation research.",
    universe: [
      `${receipt.reportDate} IJH and MDY common classes corroborated by exact identifiers.`,
      `${receipt.reportDate} IJR and SPSM common classes corroborated by exact identifiers.`,
      ...(receipt.largeCap?.status === "included" ?
        [`${receipt.reportDate} SPY and IVV common classes corroborated by exact identifiers and original USD marks.`] : []),
      "Use original listed filing share counts and the base plan's dollar capitalization thresholds.",
    ],
  };
}

function quarterlyNeutral(template: Neutral, primaryBytes: Buffer, registeredAt: string) {
  return { ...template, registeredAt, baseShadowRegistrationSha256: sha256(primaryBytes) };
}

export async function registerPublicShadowQuarter(archive: string, fundSources: string, calendar: Calendar) {
  const funds = await replayProspectiveFundSources(fundSources);
  assert.equal(funds.receipt.mode, "collect", "Registration requires a fund archive captured before the decision.");
  const { decision, entry } = prospectiveQuarter(calendar, funds.receipt.quarter);
  const existing = join(archive, publicShadowQuarterRegistrationFile);
  if (existsSync(existing)) {
    const registered = loadPublicShadowRegistration(calendar, archive);
    assert.equal(registered.registration.fundRosterReceiptSha256, funds.sha256);
    return registered;
  }
  const registeredAt = new Date().toISOString();
  const registerTime = Date.parse(registeredAt);
  assert.ok(registerTime >= Date.parse(funds.receipt.observedAt) && registerTime < Date.parse(decision.closeAt),
    "Register after receiving the fund roster and before the quarter's decision close.");
  assert.ok(!["decision", "entry", "activation-receipt.json"].some((name) => existsSync(join(archive, name))),
    "Use a fresh archive for registered capture.");
  const template = loadPublicShadowRegistration(calendar).registration;
  const primary = quarterlyPrimary(template, funds.receipt, entry.closeAt, registeredAt, funds.sha256);
  const neutral = quarterlyNeutral(parse<Neutral>(readFileSync(publicNeutralRankingFile)), Buffer.from(encode(primary)), registeredAt);
  const bundle = { schemaVersion: 1, primary, neutral, fundReceipt: funds.receipt } satisfies Bundle;
  mkdirSync(archive, { recursive: true });
  const temp = mkdtempSync(join(archive, ".registration-"));
  try {
    const staged = join(temp, publicShadowQuarterRegistrationFile);
    writeFileSync(staged, encode(bundle), { flag: "wx", mode: 0o600 });
    linkSync(staged, existing);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return loadPublicShadowRegistration(calendar, archive);
}
