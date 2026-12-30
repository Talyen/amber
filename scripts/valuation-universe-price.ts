import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { readOperatingPriceSettings } from "../src/lib/operating-valuation/dated-operating-book.ts";
import { horizonEvidence } from "../src/lib/operating-valuation/horizon-evidence.ts";
import { operatingPricePeerGroups, operatingPriceForecasts, type FormationPriceInputs } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";

import { operatingSensitivityEffects, type SensitivityCompany } from "../src/lib/operating-valuation/sensitivities.ts";

type InputCompany = SensitivityCompany & {
  ticker: string; issuerId: string; name: string; netIncomeUsd: number;
  filing: { accession: string; acceptedAt: string; periodEnd: string };
  secSic: number; health: { pass: boolean; status: string };
  materialAcquisition?: { from: string; through: string; proForma?: { logGrowth: number } };
};
type Universe = FormationPriceInputs<InputCompany> & {
  schemaVersion: number; formation: string; cutoffUtc: string; screened: number;
  captures: Record<string, string>[]; excluded: { ticker: string; issuerId?: string; cik?: string; securityId?: string; name?: string; reason: string }[];
};

const pins = {
  "fair-value-business-economics-registration.json": "5175507a59c9dc26313fad538bda1e3aa6691d8546b4ea374c0395ac32593426",
  "fair-value-operating-per-share-registration.json": "c2d04e9ca202eb76310cda39134bbfc895030c19195a39e91b42a10924896429",
  "fair-value-operating-per-share-score.json": "69759ddcec9d49cdefc96a70dde4ba28f7a51befdcf0c400f83df7a2618d6e1a",
  "fair-value-priced-growth-score.json": "003f74105a472e277952cda86792bdc53b88abe0203c3ccf7b98f5cc851498a7",
};
const { positionals, values } = parseArgs({ allowPositionals: true, options: { output: { type: "string" } } });
assert.ok(positionals.length === 1 && values.output, "Use valuation-universe-price <qualified-inputs> --output <new-snapshot>.");
const inputBytes = readFileSync(resolve(positionals[0]));
const bytes = positionals[0].endsWith(".gz") ? gunzipSync(inputBytes) : inputBytes;
const input = JSON.parse(bytes.toString("utf8")) as Universe;
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
assert.equal(input.schemaVersion, 1);
assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(input.formation) && input.cutoffUtc.startsWith(input.formation));
assert.ok(Number.isFinite(Date.parse(input.cutoffUtc)) && Date.parse(input.cutoffUtc) <= Date.now());
assert.ok(input.companies.length >= 20, "The operating valuation requires at least 20 qualified peers.");
assert.ok(Array.isArray(input.captures) && input.captures.length > 0);
for (const company of input.companies) {
  assert.ok(/^[A-Z0-9.-]+$/.test(company.ticker) && /^\d{10}$/.test(company.issuerId));
  assert.ok(Number.isFinite(company.capitalizationUsd) && company.capitalizationUsd > 0 && company.netIncomeUsd > 0);
  assert.ok(company.filing.accession && Date.parse(company.filing.acceptedAt) <= Date.parse(input.cutoffUtc));
}
const definitions = resolve("research/valuation");
const settings = readOperatingPriceSettings(name => readFileSync(resolve(definitions, name)), pins);
const terms = JSON.parse(readFileSync(resolve(definitions, "fair-value-earnings-power-registration.json"), "utf8")).model;
const horizons = [3, 5, 7] as const;
const rate = 0.10;
const minimumDiscount = 0.20;
for (const company of input.companies) {
  const growth = company.materialAcquisition?.proForma?.logGrowth;
  if (growth === undefined) continue;
  assert.ok(Number.isFinite(growth), `Invalid pro forma growth for ${company.ticker}.`);
  company.proFormaLogGrowth = Math.max(-terms.oneYearLogGrowthBound, growth);
}
const prices = operatingPriceForecasts(input, horizons, settings);
const peersByContext = new Map(operatingPricePeerGroups(input).map(group => [group.context, group.peers]));
const valued = [];
const withheld = input.excluded.map((row) => ({
  status: "withheld" as const,
  ticker: row.ticker,
  issuerId: row.issuerId ?? row.cik ?? "",
  securityId: row.securityId ?? "",
  name: row.name ?? row.ticker,
  reason: row.reason,
}));
for (const company of input.companies) {
  const withinResearchUniverse = company.health.pass && company.signals !== null && company.signals.revenueGrowth > 0;
  const forecasts = prices.get(company.securityId);
  assert.ok(forecasts);
  const targets = horizons.map((years, index) => {
    const blend = years > 3 ? forecasts[index].capped : null;
    const futureUsdPerShare = blend ?? forecasts[index].lead;
    assert.ok(Number.isFinite(futureUsdPerShare) && futureUsdPerShare > 0);
    const currentEquivalentUsdPerShare = futureUsdPerShare / (1 + rate) ** years;
    return { years, ...horizonEvidence(company.priceUsdPerShare, years), method: blend === null ? "operatingLead" : "cappedBlend",
      futureUsdPerShare, currentEquivalentUsdPerShare,
      entryCeilingUsdPerShare: currentEquivalentUsdPerShare * (1 - minimumDiscount),
      discountAtSnapshot: 1 - company.priceUsdPerShare / currentEquivalentUsdPerShare };
  });
  const five = targets[1];
  valued.push({ ticker: company.ticker, issuerId: company.issuerId, securityId: company.securityId, name: company.name,
    status: "valued", targets,
    sensitivityEffects: operatingSensitivityEffects(company, peersByContext.get(company.forecastPeerContext)!,
      five.futureUsdPerShare, (1 + rate) ** 5, settings, terms),
    scenarioOperatingEarningsPerShare: company.comparablePeriods && company.dilutedShareEvidence
      ? company.comparablePeriods.current.operatingIncome / company.comparablePeriods.current.days * 365.2425 / company.dilutedShareEvidence.current
      : null,
    onFiveYearShortlist: withinResearchUniverse && five.method === "cappedBlend" && company.priceUsdPerShare <= five.entryCeilingUsdPerShare,
    fiveYearOperatingCheck: null, formationPriceUsdPerShare: company.priceUsdPerShare, capitalizationUsd: company.capitalizationUsd,
    filingAcceptedAt: company.filing.acceptedAt, filingPeriodEnd: company.filing.periodEnd, filingAccession: company.filing.accession,
    secSic: company.secSic, withinResearchUniverse, healthStatus: company.health.status,
    ...(company.materialAcquisition ? { materialAcquisition: {
      from: company.materialAcquisition.from, through: company.materialAcquisition.through,
      ...(company.materialAcquisition.proForma ? { proFormaGrowth: Math.expm1(company.materialAcquisition.proForma.logGrowth) } : {}) } } : {}),
    modelVersion: "operating-peer-universe-v2", provisional: company.forecastPeerContext === "includingProvisional" });
}
valued.sort((a, b) => b.capitalizationUsd - a.capitalizationUsd || a.securityId.localeCompare(b.securityId));
const inputSha256 = sha256(bytes);
const snapshotSha256 = sha256(JSON.stringify({ formation: input.formation, captures: input.captures, inputSha256 }));
writeFileSync(resolve(values.output), JSON.stringify({ schemaVersion: 1, formationSession: input.formation, cutoffUtc: input.cutoffUtc,
  inputSha256, snapshotSha256, benchmarkRate: rate, minimumDiscount, valued, withheld }) + "\n", { flag: "wx" });
console.log(JSON.stringify({ screened: input.screened, qualifiedPeers: input.companies.length, valued: valued.length,
  withheld: withheld.length, formationSession: input.formation, inputSha256 }));
