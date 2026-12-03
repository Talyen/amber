import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth, type PortfolioSelection } from "./valuation-research-portfolio.ts";
import { publicNeutralExposure, selectNeutralTopFifth } from "./valuation-research-public-neutral-rankings.ts";
import { publicRankWeightedPortfolios } from "./valuation-research-public-portfolio-controls.ts";

const evidence = "research/valuation";
const registry = join(evidence, "historical-ranking-2020q2-registration.json");
const fundBySize = { large: "SPY", mid: "MDY", small: "IJR" } as const;
type Size = keyof typeof fundBySize;
const groups = ["combined", "large", "mid", "small"] as const;
const strategies = ["fair-value-gap", "shareholder-irr", "normalized-cash-yield"] as const;
type Strategy = typeof strategies[number];
type LedgerRow = {
  securityId: string;
  issuerId: string | null;
  ticker: string | null;
  datedSic: number | null;
  route: string | null;
  decisionPrice: number | null;
  forecast: { fairValueUpsidePct: number | null; shareholderIrrPct: number | null } | null;
  normalizedCashYield: { expectedReturnPct: number | null } | null;
};
type Registration = {
  schemaVersion: number; quarter: string; decisionAt: string; scheduledEntryAt: string; portfolioExitAt: string;
  minimumDistinctPairedIssuers: number; minimumSecuritiesToRankWithinNeutralGroup: number; selectionFraction: number;
  grouping: string[]; strategies: string[]; neutralGrouping: string; historySha256: string; sources: Record<string, string>;
};
type SelectedSecurity = {
  securityId: string; issuerId: string; size: Size; ticker: string; datedSic: number; route: "operating";
  decisionPrice: number; neutralExposure: string; scores: Record<Strategy, number>;
};
const parse = <T>(bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as T;
const finite = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

const [archive, output, ...extra] = process.argv.slice(2);
assert.ok(archive && !extra.length, "Supply the private valuation archive path and optional private formation output.");
const registrationBytes = readFileSync(registry);
const policy = parse<Registration>(registrationBytes);
assert.equal(policy.schemaVersion, 1);
assert.equal(policy.quarter, "2020q2");
assert.deepEqual(policy.grouping, groups);
assert.deepEqual(policy.strategies, strategies);
assert.equal(policy.selectionFraction, 1 / 5);
assert.equal(policy.neutralGrouping, "capitalization-size-business-route-two-digit-dated-sic");
assert.equal(policy.minimumDistinctPairedIssuers, 50);
assert.equal(policy.minimumSecuritiesToRankWithinNeutralGroup, 5);
const pinned = (name: string) => {
  const bytes = readFileSync(join(evidence, name));
  assert.equal(sha256(bytes), policy.sources[name], `Registered evidence changed: ${name}`);
  return bytes;
};
for (const name of Object.keys(policy.sources)) pinned(name);
assert.equal(policy.historySha256, policy.sources["history.json"]);
const { reservations } = parse<{ reservations: Record<string, { status: string; through: string }> }>(pinned("history.json"));
assert.ok(Object.values(reservations).every(({ status, through }) => status === "spent" || through < policy.decisionAt.slice(0, 10)));
const pilot = parse<Pick<Registration, "decisionAt" | "scheduledEntryAt" | "portfolioExitAt">>(pinned("pilots/spy-2020q2/registration.json"));
assert.equal(policy.decisionAt, pilot.decisionAt);
assert.equal(policy.scheduledEntryAt, pilot.scheduledEntryAt);
assert.equal(policy.portfolioExitAt, pilot.portfolioExitAt);

const engineFreeze = parse<{ engineSha256: string; formations: Record<string, { manifestSha256: string; originalHoldings: number }> }>(
  pinned("operating-size-horizons-2020q2-freeze.json"));
const decisionSources: Record<string, { manifestSha256: string; ledgerSha256: string; originalHoldings: number; eligible: number }> = {};
const securities: SelectedSecurity[] = [];
for (const size of Object.keys(fundBySize) as Size[]) {
  const fund = fundBySize[size];
  const dir = join(archive, "operating-size-horizons-" + policy.quarter, fund + "-freeze");
  const manifestBytes = readFileSync(join(dir, "manifest.json"));
  const ledgerBytes = readFileSync(join(dir, "decisions.jsonl"));
  const expected = engineFreeze.formations[fund];
  const ledgerSha256 = sha256(ledgerBytes);
  const manifestSha256 = sha256(manifestBytes);
  assert.equal(manifestSha256, expected.manifestSha256);
  const manifest = parse<{ originalHoldings: number; decisionAt: string; scheduledEntryAt: string; engine: { sha256: string };
    artifacts: Record<string, string> }>(manifestBytes);
  assert.equal(manifest.engine.sha256, engineFreeze.engineSha256);
  assert.equal(Date.parse(manifest.decisionAt), Date.parse(policy.decisionAt));
  assert.equal(manifest.scheduledEntryAt, policy.scheduledEntryAt);
  assert.equal(ledgerSha256, manifest.artifacts["decisions.jsonl"]);
  const rows = ledgerBytes.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as LedgerRow);
  assert.equal(rows.length, manifest.originalHoldings);
  assert.equal(rows.length, expected.originalHoldings);
  assert.equal(new Set(rows.map(({ securityId }) => securityId)).size, rows.length);
  const eligible = rows.flatMap((row): SelectedSecurity[] => {
    const { securityId, issuerId, ticker, route, datedSic, decisionPrice } = row;
    const gap = row.forecast?.fairValueUpsidePct;
    const irr = row.forecast?.shareholderIrrPct;
    const normalized = row.normalizedCashYield?.expectedReturnPct;
    if (!issuerId || !ticker || route !== "operating" || !finite(decisionPrice) || decisionPrice <= 0 ||
        !finite(gap) || !finite(irr) || !finite(normalized) || datedSic === null) return [];
    const neutralExposure = publicNeutralExposure({ size, datedSic, checkout: { route, rankShareholderIrrPct: irr } });
    if (!neutralExposure) return [];
    return [{ securityId, issuerId, ticker, size, route, datedSic, decisionPrice, neutralExposure,
      scores: { "fair-value-gap": gap, "shareholder-irr": irr, "normalized-cash-yield": normalized } }];
  });
  securities.push(...eligible);
  decisionSources[fund] = { manifestSha256, ledgerSha256, originalHoldings: rows.length, eligible: eligible.length };
}
assert.equal(new Set(securities.map(({ securityId }) => securityId)).size, securities.length);
assert.equal(new Set(securities.map(({ issuerId }) => issuerId)).size, securities.length);
assert.equal(new Set(securities.map(({ ticker }) => ticker)).size, securities.length);

const portfolios: Record<string, PortfolioSelection> = {};
for (const group of groups) {
  const members = group === "combined" ? securities : securities.filter(({ size }) => size === group);
  const count = members.length;
  const minimum = policy.minimumDistinctPairedIssuers;
  const eligible = members.map(({ securityId, issuerId }) => ({ securityId, issuerId, score: 0 }));
  portfolios[group + "-eligible-equal-weight"] = { eligible, issuerCount: count,
    intended: count >= minimum ? eligible.map(({ securityId }) => ({ securityId, weight: 1 / count })) : [] };
  for (const strategy of strategies) {
    const rows = members.map(({ securityId, issuerId, neutralExposure: group, scores }) => ({ securityId, issuerId, group, score: scores[strategy] }));
    portfolios[group + "-" + strategy] = selectTopFifth(rows, minimum);
    portfolios["neutral-" + group + "-" + strategy] = selectNeutralTopFifth(rows, minimum, policy.minimumSecuritiesToRankWithinNeutralGroup);
  }
}
const supported = Object.fromEntries(Object.entries(portfolios).filter(([, { intended }]) => intended.length));
const rankWeights = publicRankWeightedPortfolios(supported, securities.map(({ securityId, size, datedSic, route, scores }) =>
  ({ securityId, size, datedSic, checkout: { route, rankShareholderIrrPct: scores["shareholder-irr"] } })), {
  minimumGroup: policy.minimumSecuritiesToRankWithinNeutralGroup, neutralGroups: groups.map((group) => "neutral-" + group),
});
for (const { intended } of [...Object.values(supported), ...Object.values(rankWeights)]) {
  assert.ok(Math.abs(intended.reduce((total, { weight }) => total + weight, 0) - 1) < 1e-9);
}
const registrationSha256 = sha256(registrationBytes);
const formation = { schemaVersion: 1, scope: "historical-development", registrationSha256, policy,
  engineSha256: engineFreeze.engineSha256, decisionSources, securities, portfolios, rankWeights };
const bytes = encode(formation);
if (output) writeFileSync(output, bytes, { flag: "wx" });
const portfolioCounts = Object.fromEntries(Object.entries(portfolios).map(([name, { issuerCount, intended }]) =>
  [name, { eligibleIssuers: issuerCount, selected: intended.length }]));
console.log(JSON.stringify({ schemaVersion: 1, scope: formation.scope, registrationSha256, formationSha256: sha256(bytes),
  decisionAt: policy.decisionAt, scheduledEntryAt: policy.scheduledEntryAt, portfolioExitAt: policy.portfolioExitAt,
  engineSha256: formation.engineSha256, decisionSources, eligibleIssuers: securities.length, portfolioCounts,
  rankWeightedPortfolios: Object.keys(rankWeights).length }, null, 2));
