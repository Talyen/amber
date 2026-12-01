import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth, type PortfolioSelection } from "./valuation-research-portfolio.ts";
import { publicNeutralExposure, publicNeutralRankingFile, publicNeutralRankingPolicy, selectNeutralTopFifth } from "./valuation-research-public-neutral-rankings.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";

const registrationFile = "research/valuation/prospective-public-equal-weight-registration.json";
const incumbentFile = "research/valuation/prospective-public-incumbent-ranking-registration.json";
const actualCoverageFile = "research/valuation/prospective-public-actual-coverage-registration.json";
const rankWeightFile = "research/valuation/prospective-public-rank-weight-registration.json";
const templateFile = "research/valuation/prospective-public-shadow-registration-2026q4.json";
export type PublicRankPair = { irr: PortfolioSelection; cashYield: PortfolioSelection };
type PairedRankings = Record<string, PublicRankPair>;
type EqualWeights = Record<string, PortfolioSelection>;
export type PublicIncumbentComparisons = Record<string, { checkout: PortfolioSelection; incumbent: PortfolioSelection }>;
export type PublicActualCoverage = Record<string, { checkout: PortfolioSelection; incumbent: PortfolioSelection; cashYield: PortfolioSelection }>;
export type PublicRankWeightedPortfolios = Record<string, { intended: PortfolioSelection["intended"] }>;

export function publicEqualWeightPolicy(decisionClose: string) {
  const bytes = readFileSync(registrationFile);
  const policy = JSON.parse(bytes.toString("utf8"));
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.baseShadowRegistrationSha256, sha256(readFileSync(templateFile)));
  assert.equal(policy.firstQuarter, "2026q4");
  assert.ok(Date.parse(policy.registeredAt) < Date.parse(decisionClose), "Register the equal-weight control before formation.");
  assert.equal(policy.universe, "same-paired-eligible-listed-securities");
  assert.equal(policy.weighting, "equal-per-listed-security");
  assert.equal(policy.groups, "all-formed-primary-and-neutral-pairs");
  return sha256(bytes);
}

export function publicIncumbentRankingPolicy(decisionClose: string) {
  const bytes = readFileSync(incumbentFile);
  const policy = JSON.parse(bytes.toString("utf8"));
  const base = readFileSync(templateFile);
  const neutral = readFileSync(publicNeutralRankingFile);
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.firstQuarter, "2026q4");
  assert.equal(policy.baseShadowRegistrationSha256, sha256(base));
  assert.equal(policy.neutralRegistrationTemplateSha256, sha256(neutral));
  assert.ok(Date.parse(policy.registeredAt) < Date.parse(decisionClose), "Register the incumbent comparison before formation.");
  assert.equal(policy.universe, "paired-eligible-classes-with-finite-incumbent-shareholder-irr");
  assert.equal(policy.weighting, "registered-top-fifth-and-boundary-ties");
  assert.equal(policy.neutralExposure, "same-frozen-size-checkout-route-and-dated-sic-groups");
  const { minimumIssuers, minimumGroup, groups } = publicNeutralRankingPolicy(neutral, base, decisionClose);
  return { registrationSha256: sha256(bytes), minimumIssuers, minimumGroup, neutralGroups: groups };
}

export function publicRankWeightPolicy(decisionClose: string) {
  const bytes = readFileSync(rankWeightFile);
  const policy = JSON.parse(bytes.toString("utf8"));
  const base = readFileSync(templateFile);
  const neutral = readFileSync(publicNeutralRankingFile);
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.firstQuarter, "2026q4");
  assert.equal(policy.baseShadowRegistrationSha256, sha256(base));
  assert.equal(policy.neutralRegistrationTemplateSha256, sha256(neutral));
  assert.ok(Date.parse(policy.registeredAt) < Date.parse(decisionClose), "Register the rank-weight sensitivity before formation.");
  assert.equal(policy.selection, "same-frozen-rank-orders-and-boundary-ties");
  assert.equal(policy.weighting, "distinct-selected-scores-linearly-spaced-multipliers-2-through-1");
  assert.equal(policy.neutralExposure, "same-frozen-group-budgets-and-unranked-small-groups");
  assert.equal(policy.equalWeightControl, "retain-registered-weights");
  const { minimumGroup, groups } = publicNeutralRankingPolicy(neutral, base, decisionClose);
  return { registrationSha256: sha256(bytes), minimumGroup, neutralGroups: groups };
}

function weightByScore(orders: PortfolioSelection["intended"], scores: ReadonlyMap<string, number>) {
  const ranked = orders.map((order) => {
    const score = scores.get(order.securityId);
    assert.ok(score !== undefined && Number.isFinite(score), "A selected security needs a frozen ranking score.");
    return { ...order, score };
  });
  const distinct = [...new Set(ranked.map(({ score }) => score))].sort((a, b) => b - a);
  if (distinct.length < 2) return orders;
  const multipliers = new Map(distinct.map((score, index) => [score, 2 - index / (distinct.length - 1)]));
  const adjusted = ranked.map(({ securityId, weight, score }) => ({ securityId, weight: weight * multipliers.get(score)! }));
  const budget = orders.reduce((sum, { weight }) => sum + weight, 0);
  const total = adjusted.reduce((sum, { weight }) => sum + weight, 0);
  return adjusted.map(({ securityId, weight }) => ({ securityId, weight: weight / total * budget }));
}

export function publicRankWeightedPortfolios(portfolios: Record<string, PortfolioSelection>,
  rows: readonly (Parameters<typeof publicNeutralExposure>[0] & { securityId: string })[],
  policy: Pick<ReturnType<typeof publicRankWeightPolicy>, "minimumGroup" | "neutralGroups">): PublicRankWeightedPortfolios {
  const exposure = new Map(rows.map((row) => [row.securityId, publicNeutralExposure(row)]));
  assert.equal(exposure.size, rows.length);
  const groupFor = ({ securityId }: { securityId: string }) => {
    const group = exposure.get(securityId);
    assert.ok(group, "A neutral order needs its frozen exposure.");
    return group;
  };
  return Object.fromEntries(Object.entries(portfolios).filter(([name]) => !name.endsWith("-eligible-equal-weight"))
    .map(([name, { eligible, intended }]) => {
      const scores = new Map(eligible.map(({ securityId, score }) => [securityId, score]));
      if (!policy.neutralGroups.some((group) => name.startsWith(group + "-"))) return [name, { intended: weightByScore(intended, scores) }];
      const eligibleByGroup = Map.groupBy(eligible, groupFor);
      return [name, { intended: [...Map.groupBy(intended, groupFor)].flatMap(([group, orders]) =>
        eligibleByGroup.get(group)!.length < policy.minimumGroup ? orders : weightByScore(orders, scores)) }];
    }));
}

export function publicActualCoveragePolicy(decisionClose: string) {
  const bytes = readFileSync(actualCoverageFile);
  const policy = JSON.parse(bytes.toString("utf8"));
  const base = readFileSync(templateFile);
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.firstQuarter, "2026q4");
  assert.equal(policy.baseShadowRegistrationSha256, sha256(base));
  assert.ok(Date.parse(policy.registeredAt) < Date.parse(decisionClose), "Register actual-coverage rankings before formation.");
  assert.equal(policy.universe, "each-strategy-own-listed-classes-with-finite-decision-score");
  assert.equal(policy.weighting, "registered-top-fifth-and-boundary-ties");
  assert.equal(policy.groups, "registered-primary-groups");
  const { comparison: { grouping, minimumDistinctPairedIssuers, selectionFraction } } = JSON.parse(base.toString("utf8")) as {
    comparison: { grouping: string[]; minimumDistinctPairedIssuers: number; selectionFraction: number };
  };
  assert.equal(selectionFraction, 0.2);
  assert.deepEqual(grouping, ["combined", "large", "mid", "small"]);
  assert.ok(Number.isInteger(minimumDistinctPairedIssuers) && minimumDistinctPairedIssuers > 0);
  return { registrationSha256: sha256(bytes), groups: grouping, minimumIssuers: minimumDistinctPairedIssuers };
}

type ActualCoverageRules = Pick<ReturnType<typeof publicActualCoveragePolicy>, "groups" | "minimumIssuers">;
type ActualCoverageRow = Pick<ForecastRow, "securityId" | "issuerId" | "size"> & {
  checkout: Pick<ForecastRow["checkout"], "rankShareholderIrrPct">;
  incumbent: Pick<ForecastRow["incumbent"], "rankShareholderIrrPct">;
  controls: { returnPct: number | null } | null;
};

export function publicActualCoverageRankings(rows: readonly ActualCoverageRow[], rules: ActualCoverageRules): PublicActualCoverage {
  return Object.fromEntries(rules.groups.map((group) => {
    const eligible = rows.filter((row): row is ActualCoverageRow & { issuerId: string } =>
      !!row.issuerId && (group === "combined" || row.size === group));
    const rank = (score: (row: ActualCoverageRow) => number | null) => selectTopFifth(eligible.map((row) => ({
      securityId: row.securityId, issuerId: row.issuerId, score: score(row),
    })), rules.minimumIssuers);
    return [group, {
      checkout: rank((row) => row.checkout.rankShareholderIrrPct),
      incumbent: rank((row) => row.incumbent.rankShareholderIrrPct),
      cashYield: rank((row) => row.controls?.returnPct ?? null),
    }];
  }));
}

export function publicActualCoverageNames(group: string) {
  return { checkout: `${group}-actual-checkout-shareholder-irr`, incumbent: `${group}-actual-incumbent-shareholder-irr`,
    cashYield: `${group}-actual-cash-yield` };
}

type RankingWindow = Pick<ReturnType<typeof publicIncumbentRankingPolicy>, "minimumIssuers" | "minimumGroup" | "neutralGroups">;
type IncumbentRow = Pick<ForecastRow, "securityId" | "issuerId" | "size" | "datedSic"> & {
  checkout: Pick<ForecastRow["checkout"], "route" | "rankShareholderIrrPct">;
  incumbent: Pick<ForecastRow["incumbent"], "rankShareholderIrrPct">;
};

export function publicIncumbentComparisons(pairs: PairedRankings, rows: readonly IncumbentRow[], rules: RankingWindow): PublicIncumbentComparisons {
  const forecast = new Map(rows.map((row) => [row.securityId, row]));
  assert.equal(forecast.size, rows.length);
  return Object.fromEntries(Object.entries(pairs).map(([name, { irr }]) => {
    const neutral = rules.neutralGroups.includes(name);
    const matched = irr.eligible.flatMap(({ securityId, issuerId, score }) => {
      const row = forecast.get(securityId);
      assert.ok(row && row.issuerId === issuerId && row.checkout.rankShareholderIrrPct === score);
      const incumbent = row.incumbent.rankShareholderIrrPct;
      if (incumbent === null || !Number.isFinite(incumbent)) return [];
      const group = neutral ? publicNeutralExposure(row) : name;
      assert.ok(group, "The matched incumbent must use the frozen neutral exposure.");
      return [{ securityId, issuerId, group, checkout: score, incumbent }];
    });
    const select = (field: "checkout" | "incumbent") => neutral
      ? selectNeutralTopFifth(matched.map(({ securityId, issuerId, group, [field]: score }) =>
        ({ securityId, issuerId, group, score })), rules.minimumIssuers, rules.minimumGroup)
      : selectTopFifth(matched.map(({ securityId, issuerId, [field]: score }) =>
        ({ securityId, issuerId, score })), rules.minimumIssuers);
    return [name, { checkout: select("checkout"), incumbent: select("incumbent") }];
  }));
}

export function publicEqualWeightControls(pairs: PairedRankings): EqualWeights {
  const members = ({ eligible }: PortfolioSelection) => eligible.map(({ securityId, issuerId }) => ({ securityId, issuerId, score: 0 }))
    .sort((a, b) => a.securityId.localeCompare(b.securityId));
  return Object.fromEntries(Object.entries(pairs).map(([group, { irr, cashYield }]) => {
    const eligible = members(irr);
    assert.deepEqual(members(cashYield), eligible, "The paired ranks must have the same eligible security classes and issuers.");
    assert.equal(new Set(eligible.map(({ securityId }) => securityId)).size, eligible.length);
    const issuerCount = new Set(eligible.map(({ issuerId }) => issuerId)).size;
    assert.equal(irr.issuerCount, issuerCount);
    assert.equal(cashYield.issuerCount, issuerCount);
    assert.equal(Boolean(irr.intended.length), Boolean(cashYield.intended.length), "Apply the same formation floor to both paired ranks.");
    return [group, { issuerCount, eligible, intended: irr.intended.length
      ? eligible.map(({ securityId }) => ({ securityId, weight: 1 / eligible.length })) : [] }];
  }));
}

export function publicShadowPortfolios(pairs: PairedRankings, groups: readonly string[], equalWeight?: EqualWeights,
  incumbent?: { comparisons: PublicIncumbentComparisons; rows: readonly IncumbentRow[]; rules: RankingWindow },
  actual?: { rankings: PublicActualCoverage; rows: readonly ActualCoverageRow[]; rules: ActualCoverageRules }) {
  if (equalWeight) {
    assert.deepEqual(Object.keys(pairs).sort(), [...groups].sort());
    assert.deepEqual(equalWeight, publicEqualWeightControls(pairs), "The equal-weight controls must reproduce from their original eligible classes.");
  }
  if (incumbent) {
    assert.ok(equalWeight);
    assert.deepEqual(incumbent.comparisons, publicIncumbentComparisons(pairs, incumbent.rows, incumbent.rules),
      "The matched incumbent and checkout orders must reproduce from the original forecasts.");
  }
  const portfolios = groups.flatMap((group) => {
    const pair = pairs[group];
    assert.ok(pair);
    const orders: [string, PortfolioSelection][] = [[`${group}-shareholder-irr`, pair.irr], [`${group}-cash-yield`, pair.cashYield]];
    if (equalWeight) orders.push([`${group}-eligible-equal-weight`, equalWeight[group]]);
    if (incumbent) orders.push([`${group}-matched-shareholder-irr`, incumbent.comparisons[group].checkout],
      [`${group}-matched-incumbent-shareholder-irr`, incumbent.comparisons[group].incumbent]);
    return orders;
  });
  if (actual) {
    assert.ok(actual.rules.groups.every((group) => groups.includes(group)));
    assert.deepEqual(actual.rankings, publicActualCoverageRankings(actual.rows, actual.rules),
      "Actual-coverage orders must reproduce from their own eligible scores.");
    for (const [group, { checkout, incumbent, cashYield }] of Object.entries(actual.rankings)) {
      const names = publicActualCoverageNames(group);
      portfolios.push([names.checkout, checkout], [names.incumbent, incumbent], [names.cashYield, cashYield]);
    }
  }
  return Object.fromEntries(portfolios);
}
