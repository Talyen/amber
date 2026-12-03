import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth, type PortfolioSelection } from "./valuation-research-portfolio.ts";

const research = "research/valuation";
const pilot = "spy-2020q2";
const signals = ["incumbent-fair-value-gap", "incumbent-shareholder-return", "normalized-cash-yield"] as const;
const minimumRankedGroup = 5;
type Strategy = typeof signals[number];
type Orders = PortfolioSelection["intended"];
type Decision = {
  securityId: string; issuerId: string | null; decisionAt: string; scheduledEntryAt: string;
  decisionPrice: number | null; datedSic: number | null; route: string | null; latestFilingAccession: string | null;
};
type Formation = {
  id: string; originalHoldings: number; decisionAt: string; scheduledEntryAt: string;
  decisionRowsSha256: string; intendedWeightsSha256: string;
};
type Archive = {
  marketScopeSha256: string; pilotPolicySha256: string; rankerSha256: string;
  eligibility: { minimumDistinctIssuersPerRank: number }; formations: Formation[];
};

const read = <T>(raw: Buffer): T => JSON.parse(raw.toString("utf8")) as T;
function pinned(file: string | URL, expected?: string) {
  const raw = readFileSync(file);
  if (expected !== undefined) assert.equal(sha256(raw), expected, String(file));
  return raw;
}

function activeShare(left: Orders, right: Orders) {
  const weights = new Map(left.map(({ securityId, weight }) => [securityId, weight]));
  for (const { securityId, weight } of right) weights.set(securityId, (weights.get(securityId) ?? 0) - weight);
  return [...weights.values()].reduce((sum, value) => sum + Math.abs(value), 0) / 2;
}

function pinFormation(formation: Formation, privateArchive: string, minimumIssuers: number) {
  const file = (pilotName: string, expected: string) => pinned(formation.id === pilot
    ? join(research, "pilots", pilot, "decision-v2", pilotName)
    : join(privateArchive, "snapshots", "objects", expected), expected);
  const frozen = file("decisions.jsonl", formation.decisionRowsSha256).toString("utf8").trimEnd().split("\n")
    .map((line) => JSON.parse(line) as Decision);
  const byId = new Map(frozen.map((row) => [row.securityId, row]));
  assert.equal(frozen.length, formation.originalHoldings);
  assert.equal(byId.size, formation.originalHoldings);
  const decisionAt = Date.parse(formation.decisionAt), entryAt = Date.parse(formation.scheduledEntryAt);
  assert.ok(decisionAt < entryAt && frozen.every((row) =>
    Date.parse(row.decisionAt) === decisionAt && Date.parse(row.scheduledEntryAt) === entryAt), formation.id);

  const originals = read<Record<Strategy, PortfolioSelection>>(file("portfolios.json", formation.intendedWeightsSha256));
  const scoreMaps = Object.fromEntries(signals.map((signal) => {
    const rows = originals[signal].eligible;
    const scores = new Map(rows.map((row) => {
      const decision = byId.get(row.securityId);
      assert.ok(decision && decision.issuerId === row.issuerId && decision.decisionPrice && decision.decisionPrice > 0);
      assert.ok(/^\d{10}$/.test(row.issuerId) && Number.isFinite(row.score), row.securityId);
      return [row.securityId, row];
    }));
    assert.equal(scores.size, rows.length);
    return [signal, scores];
  })) as Record<Strategy, Map<string, PortfolioSelection["eligible"][number]>>;
  // Keep the original fair-value ordering, so each group also has stable replay order.
  const common = [...scoreMaps[signals[0]].keys()].filter((securityId) => signals.every((signal) => scoreMaps[signal].has(securityId)));
  const withoutDatedClassification: string[] = [];
  const classified = common.flatMap((securityId) => {
    const { issuerId, datedSic, route, latestFilingAccession } = byId.get(securityId)!;
    if (!route || datedSic === null || !Number.isInteger(datedSic) || datedSic <= 0 || datedSic > 9999 ||
        !latestFilingAccession || !/^\d{10}-\d{2}-\d{6}$/.test(latestFilingAccession)) {
      withoutDatedClassification.push(securityId);
      return [];
    }
    return [{ securityId, issuerId, group: `${route}/${String(datedSic).padStart(4, "0").slice(0, 2)}` }];
  });
  const distinctIssuers = new Set(classified.map(({ issuerId }) => issuerId)).size;
  const groups = Map.groupBy(classified, ({ group }) => group);
  const meetsIssuerFloor = distinctIssuers >= minimumIssuers;
  const eligible = classified.map(({ securityId }) => securityId);
  const equal = meetsIssuerFloor ? eligible.map((securityId) => ({ securityId, weight: 1 / eligible.length })) : [];
  const portfolios = Object.fromEntries(signals.map((signal) => {
    const scores = scoreMaps[signal];
    const commonRank = selectTopFifth(eligible.map((securityId) => scores.get(securityId)!), minimumIssuers).intended;
    const neutralRank: Orders = meetsIssuerFloor ? [...groups.values()].flatMap((members) => {
      if (members.length < minimumRankedGroup) {
        return members.map(({ securityId }) => ({ securityId, weight: 1 / eligible.length }));
      }
      const ranked = selectTopFifth(members.map(({ securityId }) => scores.get(securityId)!)).intended;
      return ranked.map(({ securityId, weight }) => ({ securityId, weight: weight * members.length / eligible.length }));
    }) : [];
    const groupWeights = new Map<string, number>();
    const groupById = new Map(classified.map(({ securityId, group }) => [securityId, group]));
    for (const { securityId, weight } of neutralRank) {
      const group = groupById.get(securityId)!;
      assert.ok(group && Number.isFinite(weight) && weight > 0);
      groupWeights.set(group, (groupWeights.get(group) ?? 0) + weight);
    }
    assert.ok(Math.abs(commonRank.reduce((sum, { weight }) => sum + weight, 0) - (meetsIssuerFloor ? 1 : 0)) < 1e-12);
    if (meetsIssuerFloor) for (const [group, members] of groups) {
      assert.ok(Math.abs(groupWeights.get(group)! - members.length / eligible.length) < 1e-12, group);
    }
    return [signal, { commonRank, neutralRank }];
  })) as Record<Strategy, { commonRank: Orders; neutralRank: Orders }>;

  const orders = { id: formation.id, decisionAt: formation.decisionAt, scheduledEntryAt: formation.scheduledEntryAt,
    eligible: classified, withoutDatedClassification, equalWeight: equal, portfolios };
  const receipt = {
    id: formation.id, decisionRowsSha256: formation.decisionRowsSha256, originalWeightsSha256: formation.intendedWeightsSha256,
    commonEligibleSecurities: common.length, classifiedSecurities: eligible.length, distinctIssuers, meetsIssuerFloor,
    groups: Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, members]) => [group, members.length])),
    smallGroupWeight: eligible.length ? [...groups.values()].filter((members) => members.length < minimumRankedGroup)
      .reduce((sum, members) => sum + members.length, 0) / eligible.length : null,
    strategyCoverage: Object.fromEntries(signals.map((signal) => [signal, {
      commonSelections: portfolios[signal].commonRank.length, neutralSelections: portfolios[signal].neutralRank.length,
      activeShareNeutralVersusCommon: meetsIssuerFloor ? activeShare(portfolios[signal].neutralRank, portfolios[signal].commonRank) : null,
    }])),
    pairedActiveShare: signals.flatMap((strategy, index) => signals.slice(index + 1).map((reference) => ({
      strategy, reference,
      common: meetsIssuerFloor ? activeShare(portfolios[strategy].commonRank, portfolios[reference].commonRank) : null,
      neutral: meetsIssuerFloor ? activeShare(portfolios[strategy].neutralRank, portfolios[reference].neutralRank) : null,
    }))),
  };
  return { orders, receipt };
}

const [privateArchive, outputOrders] = process.argv.slice(2);
assert.ok(privateArchive && outputOrders, "Supply the private archive and an output path for the frozen neutral portfolios.");
const raw = readFileSync(join(research, "market-expansion-portfolio-receipt.json"));
const original = read<Archive>(raw);
pinned(join(research, "market-expansion-scope-receipt.json"), original.marketScopeSha256);
pinned(join(research, "pilots", pilot, "policy.json"), original.pilotPolicySha256);
pinned(new URL("./valuation-research-portfolio.ts", import.meta.url), original.rankerSha256);
assert.equal(original.formations.length, 8);
assert.equal(new Set(original.formations.map(({ id }) => id)).size, original.formations.length);
const results = original.formations.map((formation) => pinFormation(formation, resolve(privateArchive), original.eligibility.minimumDistinctIssuersPerRank));
const orderBytes = encode({ schemaVersion: 1, formationOnly: true, formations: results.map(({ orders }) => orders) });
writeFileSync(outputOrders, orderBytes, { flag: "wx" });
console.log(JSON.stringify({ schemaVersion: 1, mode: "frozen-formation-only-market-rankings",
  originalPortfolioReceiptSha256: sha256(raw), ordersSha256: sha256(orderBytes), minimumRankedGroup,
  minimumDistinctIssuers: original.eligibility.minimumDistinctIssuersPerRank, groupedBy: "business-route-and-two-digit-dated-sic",
  formations: results.map(({ receipt }) => receipt) }, null, 2));
