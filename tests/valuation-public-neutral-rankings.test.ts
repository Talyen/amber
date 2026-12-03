import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  publicNeutralRankingPolicy, publicNeutralRankings,
} from "../scripts/valuation-research-public-neutral-rankings.ts";

test("neutral portfolios share group weights, including small groups and boundary ties", () => {
  const rows = Array.from({ length: 11 }, (_, i): Parameters<typeof publicNeutralRankings>[0][number] => ({
    issuerId: String(i + 1),
    securityId: `security-${i}`,
    size: i >= 5 && i < 9 ? "mid" : "large",
    datedSic: 2010,
    checkout: { route: i >= 9 ? "commodity" : "operating", rankShareholderIrrPct: i <= 1 ? 9 : -i },
    controls: { returnPct: i },
  }));
  rows.push({ ...rows[0], securityId: "missing-sic", datedSic: null });
  rows.push({ ...rows[0], securityId: "missing-size", size: null });
  rows.push({ ...rows[0], securityId: "missing-score", controls: null });
  const pair = publicNeutralRankings(rows, 11, 5);
  assert.equal(pair.eligibleIssuers, 11);
  assert.equal(pair.groupCount, 3);
  assert.equal(pair.smallGroupWeight, 6 / 11);
  assert.deepEqual(pair.irr.eligible.map(({ securityId }) => securityId), pair.cashYield.eligible.map(({ securityId }) => securityId));
  assert.deepEqual(pair.irr.intended.slice(0, 2), [
    { securityId: "security-0", weight: 2.5 / 11 }, { securityId: "security-1", weight: 2.5 / 11 },
  ]);
  assert.deepEqual(pair.cashYield.intended[0], { securityId: "security-4", weight: 5 / 11 });
  assert.deepEqual(pair.irr.intended.slice(2), pair.cashYield.intended.slice(1));
  const withDuplicateIssuer = [...rows, { ...rows[0], securityId: "second-listed-class" }];
  const belowFloor = publicNeutralRankings(withDuplicateIssuer, 12, 5);
  assert.equal(belowFloor.eligibleIssuers, 11);
  assert.deepEqual(belowFloor.irr.intended, []);
  assert.deepEqual(belowFloor.cashYield.intended, []);
});

test("the secondary comparison is registered before the existing decision close", () => {
  const reference = new URL("../research/valuation/", import.meta.url);
  const base = readFileSync(new URL("prospective-public-shadow-registration-2026q4.json", reference));
  const neutral = readFileSync(new URL("prospective-public-neutral-registration-2026q4.json", reference));
  const decision = JSON.parse(base.toString("utf8")).decisionClose as string;
  const policy = publicNeutralRankingPolicy(neutral, base, decision);
  assert.deepEqual(policy.groups, ["neutral-combined", "neutral-large", "neutral-mid", "neutral-small"]);
  assert.equal(policy.minimumIssuers, 50);
  assert.equal(policy.minimumGroup, 5);
  assert.throws(() => publicNeutralRankingPolicy(neutral, Buffer.concat([base, Buffer.from(" ")]), decision));
  assert.throws(() => publicNeutralRankingPolicy(neutral, base, "2026-11-01T00:00:00Z"), /before formation/);
});
