/** Load a forecast snapshot and its matching source-qualified operating inputs. */
import type { Underwriting } from "./five-year-operating-check.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ChallengerCompany } from "./valuation-research-operating-challengers.ts";
import type { FormationPriceInputs, OperatingPriceSettings } from "./valuation-research-operating-price.ts";

type Pins = {
  screenRegistration: { formation: string; cutoffUtc: string; modelInputs: Record<string, string>; classLedgerSha256: string };
  classSourceReceiptSha256: string;
  capture: { manifestSha256: string } | null;
};
type DatedFiling = { form: string; accession: string; periodEnd: string; acceptedAt: string };
export type DatedOperatingCompany = ChallengerCompany & {
  ticker: string; issuerId: string; health: { pass: boolean; status: string };
  filing: DatedFiling;
  comparablePeriods: { current: { start: string; end: string } } | null;
};
type Inputs = FormationPriceInputs<DatedOperatingCompany> & {
  schemaVersion: 1; formation: string; cutoffUtc: string; snapshotSha256: string; registrationSha256: string; sources: Pins;
  withheld: { securityId: string; ticker: string; issuerId: string; name: string; reason: string }[];
};
type FrozenCompany = {
  ticker: string; issuerId: string; securityId: string; name: string; healthyGrowth: boolean; formationPrice: number;
  marketCapitalizationProxy: number; filing: DatedFiling; sourceTier?: "provisional-earnings-release";
  horizons: Record<string, { underwriting?: Record<string, Underwriting | null>; forecasts: Record<string, { horizonPrice: number | null }> }>;
};
type FrozenBook = {
  formation: string; registrationSha256: string; sources: Pins; coveredUniverse: number;
  discount: number; benchmarkRates: number[]; companies: FrozenCompany[];
};

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8"));
export type ReadOperatingDefinition = (name: string) => Buffer;

function pinned<T>(read: ReadOperatingDefinition, name: string, expected: string) {
  const bytes = read(name);
  assert.equal(digest(bytes), expected, `The registered valuation input changed: ${name}.`);
  return parse<T>(bytes);
}

export function readOperatingPriceSettings(read: ReadOperatingDefinition, pins: Record<string, string>): OperatingPriceSettings {
  const lead: OperatingPriceSettings["lead"] = {
    registration: pinned(read, "fair-value-operating-per-share-registration.json", pins["fair-value-operating-per-share-registration.json"]),
    pricedGrowth: pinned<{ models: { growthHurdle: OperatingPriceSettings["lead"]["pricedGrowth"] } }>(
      read, "fair-value-priced-growth-score.json", pins["fair-value-priced-growth-score.json"]).models.growthHurdle,
    twoSidedPerShare: pinned<{ assumptions: { twoSidedPerShare: { settings: OperatingPriceSettings["lead"]["twoSidedPerShare"] } } }>(
      read, "fair-value-operating-per-share-score.json", pins["fair-value-operating-per-share-score.json"]).assumptions.twoSidedPerShare.settings,
  };
  const growth = pinned<OperatingPriceSettings["growth"]>(read, "fair-value-business-economics-registration.json",
    pins["fair-value-business-economics-registration.json"]);
  const { cappedRulesSha256 } = parse<{ cappedRulesSha256: string }>(read("fair-value-recover-balance-registration.json"));
  const { candidates } = pinned<{ candidates: { equalBlendCappedAt40Pct: OperatingPriceSettings["cap"] } }>(
    read, "fair-value-capped-transfer-registration.json", cappedRulesSha256);
  return { lead, growth, cap: candidates.equalBlendCappedAt40Pct };
}

export function loadDatedOperatingBook(inputFile: string, snapshotFile: string, read: ReadOperatingDefinition) {
  const inputsBytes = readFileSync(inputFile), snapshotBytes = readFileSync(snapshotFile);
  const inputs = parse<Inputs>(inputsBytes), book = parse<FrozenBook>(snapshotBytes);
  assert.equal(inputs.schemaVersion, 1);
  assert.equal(inputs.snapshotSha256, digest(snapshotBytes), "Inputs refer to a different forecast snapshot.");
  assert.equal(inputs.formation, book.formation);
  assert.equal(inputs.registrationSha256, book.registrationSha256);
  assert.deepEqual(inputs.sources, book.sources, "Source provenance differs between the inputs and snapshot.");
  const source = new Map(inputs.companies.map(row => [row.securityId, row]));
  assert.equal(source.size, inputs.companies.length, "Duplicate company in the dated operating inputs.");
  assert.equal(source.size, book.companies.length, "The dated forecast and input company counts differ.");
  for (const company of book.companies) {
    const row = source.get(company.securityId);
    assert.ok(row, `No dated operating input for ${company.securityId}.`);
    source.delete(company.securityId);
    assert.deepEqual([row.ticker, row.issuerId, row.priceUsdPerShare, row.capitalizationUsd, row.filing],
      [company.ticker, company.issuerId, company.formationPrice, company.marketCapitalizationProxy, company.filing],
      `Dated quote, size, filing or identity differs for ${company.ticker}.`);
    assert.equal(row.health.pass && (row.signals?.revenueGrowth ?? 0) > 0, company.healthyGrowth);
    assert.equal(row.forecastPeerContext, company.sourceTier === "provisional-earnings-release" ? "includingProvisional" : "periodic");
  }
  return {
    inputs,
    book,
    inputSha256: digest(inputsBytes),
    settings: readOperatingPriceSettings(read, book.sources.screenRegistration.modelInputs),
  };
}
