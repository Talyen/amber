import assert from "node:assert/strict";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth, type PortfolioSelection } from "./valuation-research-portfolio.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";

export const publicNeutralRankingFile = "research/valuation/prospective-public-neutral-registration-2026q4.json";
const neutralGroup = (group: string) => `neutral-${group}`;

export function publicNeutralRankingPolicy(bytes: Buffer, base: Buffer, decisionClose: string) {
  const policy = JSON.parse(bytes.toString("utf8")) as {
    schemaVersion: number; registeredAt: string; baseShadowRegistrationSha256: string; grouping: string;
    minimumSecuritiesToRankWithinGroup: number;
  };
  const registration = JSON.parse(base.toString("utf8")) as {
    comparison: { grouping: string[]; selectionFraction: number; minimumDistinctPairedIssuers: number };
  };
  const { grouping, selectionFraction, minimumDistinctPairedIssuers } = registration.comparison;
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.baseShadowRegistrationSha256, sha256(base));
  assert.ok(Date.parse(policy.registeredAt) < Date.parse(decisionClose), "Register the neutral comparison before formation.");
  assert.equal(policy.grouping, "capitalization-size-business-route-two-digit-dated-sic");
  assert.equal(policy.minimumSecuritiesToRankWithinGroup, 5);
  assert.equal(selectionFraction, 0.2);
  assert.ok(Number.isInteger(minimumDistinctPairedIssuers) && minimumDistinctPairedIssuers > 0);
  return { minimumIssuers: minimumDistinctPairedIssuers, minimumGroup: policy.minimumSecuritiesToRankWithinGroup,
    groups: grouping.map(neutralGroup), registrationSha256: sha256(bytes) };
}

type Row = Pick<ForecastRow, "issuerId" | "securityId" | "datedSic" | "size"> & {
  checkout: Pick<ForecastRow["checkout"], "route" | "rankShareholderIrrPct">;
  controls: { returnPct: number | null } | null;
};

export function publicNeutralExposure({ datedSic, size, checkout }: Pick<Row, "datedSic" | "size" | "checkout">) {
  if (!size || !checkout.route || datedSic === null || datedSic <= 0 || datedSic > 9999 || !Number.isInteger(datedSic)) return null;
  return `${size}/${checkout.route}/${String(datedSic).padStart(4, "0").slice(0, 2)}`;
}

type GroupedScore = PortfolioSelection["eligible"][number] & { group: string };

export function selectNeutralTopFifth(rows: GroupedScore[], minimumIssuers: number, minimumGroup: number): PortfolioSelection {
  const eligible = rows.map(({ securityId, issuerId, score }) => ({ securityId, issuerId, score }));
  const issuerCount = new Set(rows.map(({ issuerId }) => issuerId)).size;
  if (issuerCount < minimumIssuers) return { eligible, issuerCount, intended: [] };
  const groups = Map.groupBy(rows, ({ group }) => group);
  const intended = [...groups.values()].flatMap((members) => members.length < minimumGroup
    ? members.map(({ securityId }) => ({ securityId, weight: 1 / rows.length }))
    : selectTopFifth(members).intended.map(({ securityId, weight }) => ({ securityId, weight: weight * members.length / rows.length })));
  return { eligible, issuerCount, intended };
}

export function publicNeutralRankings(rows: readonly Row[], minimumIssuers: number, minimumGroup: number) {
  const eligible = rows.flatMap((row) => {
    const { issuerId, securityId, checkout, controls } = row;
    const irr = checkout.rankShareholderIrrPct;
    const cashYield = controls?.returnPct;
    const group = publicNeutralExposure(row);
    if (!issuerId || !group || irr === null || !Number.isFinite(irr) ||
        cashYield == null || !Number.isFinite(cashYield)) return [];
    return [{ issuerId, securityId, irr, cashYield, group }];
  });
  assert.equal(new Set(eligible.map(({ securityId }) => securityId)).size, eligible.length);
  const issuerCount = new Set(eligible.map(({ issuerId }) => issuerId)).size;
  const groups = Map.groupBy(eligible, ({ group }) => group);
  const select = (field: "irr" | "cashYield") => selectNeutralTopFifth(eligible.map(({ securityId, issuerId, group, [field]: score }) =>
    ({ securityId, issuerId, group, score })), minimumIssuers, minimumGroup);
  const smallGroupSecurities = [...groups.values()].filter((members) => members.length < minimumGroup)
    .reduce((sum, members) => sum + members.length, 0);
  return { irr: select("irr"), cashYield: select("cashYield"), eligibleIssuers: issuerCount,
    groupCount: groups.size, smallGroupWeight: eligible.length ? smallGroupSecurities / eligible.length : null };
}
