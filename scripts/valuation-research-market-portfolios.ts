import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth } from "./valuation-research-portfolio.ts";

const root = "research/valuation";
const objects = ".valuation-backtest/snapshots/objects";
const pilot = "spy-2020q2";
const parse = <T>(bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as T;
const pretty = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

type Ref = string | { sha256: string };
type Formation = { id: string; holdingsFund: string; decisionAt: string; scheduledEntryAt: string;
  portfolioExitAt: string; originalHoldings: number; formationFreezeSha256: string; decisionRowsSha256: string };
type Decision = { securityId: string; issuerId: string | null; decisionAt: string; scheduledEntryAt: string;
  decisionPrice: number | null; forecast?: { fairValueUpsidePct: number | null; shareholderIrrPct: number | null } | null;
  normalizedCashYield?: { expectedReturnPct: number } | null };
type PilotPolicy = { decisionQuote: { minNotionalVolumeUsd: number }; ranking: { standaloneMinimumIssuers: number };
  control: { cashYieldGrowthPct: number }; wealth: { entryBps: number; exitBps: number; reinvestmentBps: number } };
type Freeze = { artifacts: Record<string, Ref>; policy?: Ref; policySha256?: string };

function digest(ref: Ref) {
  return typeof ref === "string" ? ref : ref.sha256;
}

function checked(path: string, expected: string) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), expected, `Changed formation input: ${path}`);
  return bytes;
}

function object(ref: Ref) {
  const expected = digest(ref);
  assert.match(expected, /^[a-f0-9]{64}$/);
  return checked(join(objects, expected), expected);
}

function replay() {
  const scope = readFileSync(join(root, "market-expansion-scope-receipt.json"));
  const { formations } = parse<{ formations: Formation[] }>(scope);
  const pilotPolicy = readFileSync(join(root, "pilots", pilot, "policy.json"));
  const common = parse<PilotPolicy>(pilotPolicy);
  const output = formations.map((formation) => {
    const isPilot = formation.id === pilot;
    const isIvv = formation.holdingsFund === "IVV";
    assert.match(formation.id, /^(?:spy|ivv)-\d{4}q[1-4]$/);
    const location = isPilot ? join(root, "pilots", pilot) : join(root, "cohorts", formation.id);
    const freezePath = isPilot ? "decision-v2/manifest.json" : "forecast-freeze-receipt.json";
    const freeze = parse<Freeze>(checked(join(location, freezePath), formation.formationFreezeSha256));
    const decisionRef = freeze.artifacts.decisions ?? freeze.artifacts["decisions.jsonl"];
    assert.equal(digest(decisionRef), formation.decisionRowsSha256);
    const decisions = isPilot
      ? checked(join(location, "decision-v2", "decisions.jsonl"), digest(decisionRef))
      : object(decisionRef);
    const rows = decisions.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Decision);
    assert.equal(rows.length, formation.originalHoldings);
    assert.equal(new Set(rows.map((row) => row.securityId)).size, rows.length);
    const policyRef = isIvv ? freeze.artifacts.policy ?? freeze.artifacts["fundamental-policy.json"]
      : isPilot ? freeze.policySha256! : freeze.policy!;
    const policySha256 = digest(policyRef);
    if (isIvv) {
      const policy = parse<{ formationLedgerSha256: string; minimumNotionalUsd: number; normalizedMatureGrowthPct: number }>(
        object(policyRef),
      );
      assert.equal(policy.formationLedgerSha256, formation.decisionRowsSha256);
      assert.equal(policy.minimumNotionalUsd, common.decisionQuote.minNotionalVolumeUsd);
      assert.equal(policy.normalizedMatureGrowthPct, common.control.cashYieldGrowthPct);
    } else {
      const policy = parse<PilotPolicy>(checked(join(location, "policy.json"), policySha256));
      assert.equal(policy.decisionQuote.minNotionalVolumeUsd, common.decisionQuote.minNotionalVolumeUsd);
      assert.deepEqual(policy.ranking, common.ranking);
      assert.deepEqual(policy.control, common.control);
      assert.deepEqual(policy.wealth, common.wealth);
    }

    assert.ok(rows.every((row) => Date.parse(row.decisionAt) === Date.parse(formation.decisionAt) &&
      Date.parse(row.scheduledEntryAt) === Date.parse(formation.scheduledEntryAt)), formation.id);
    const ranking = (score: (row: Decision) => number | null) => selectTopFifth(rows.flatMap((row) => {
      const value = score(row);
      if (value === null) return [];
      assert.ok(row.issuerId && row.decisionPrice && row.decisionPrice > 0 && Number.isFinite(value), row.securityId);
      return [{ securityId: row.securityId, issuerId: row.issuerId, score: value }];
    }), common.ranking.standaloneMinimumIssuers);
    const fair = ranking((row) => row.forecast?.fairValueUpsidePct ?? null);
    const shareholder = ranking((row) => row.forecast?.shareholderIrrPct ?? null);
    const normalized = ranking((row) => row.normalizedCashYield?.expectedReturnPct ?? null);
    const eligible = [...new Set([...fair.eligible, ...shareholder.eligible, ...normalized.eligible]
      .map((row) => row.securityId))].sort();
    const portfolios = {
      "incumbent-fair-value-gap": fair,
      "incumbent-shareholder-return": shareholder,
      "normalized-cash-yield": normalized,
      "eligible-equal-weight": { eligible, intended: eligible.map((securityId) => ({ securityId, weight: 1 / eligible.length })) },
    };
    const weights = pretty(portfolios);
    const weightsSha = sha256(weights);
    const original = freeze.artifacts.portfolios ?? freeze.artifacts["portfolios.json"];
    if (original) {
      if (isPilot) checked(join(location, "decision-v2", "portfolios.json"), digest(original));
      else object(original);
      assert.equal(weightsSha, digest(original), `Original portfolio weights changed: ${formation.id}`);
    } else {
      assert.ok(isIvv, `Missing original portfolio archive for ${formation.id}`);
      const path = join(objects, weightsSha);
      if (existsSync(path)) checked(path, weightsSha);
      else writeFileSync(path, weights, { flag: "wx" });
    }
    return {
      ...formation, policySha256, intendedWeightsSha256: weightsSha,
      disposition: original ? "verified-original-weights" : "new-formation-only-weights",
      securityIdentity: isIvv ? "original-holding-key-requires-share-class-crosswalk" : "source-listed-share-class-identifier",
      eligibleEqualWeightSecurities: eligible.length,
      strategies: Object.fromEntries(Object.entries(portfolios).map(([key, strategy]) =>
        [key, { eligibleSecurities: strategy.eligible.length, intendedSecurities: strategy.intended.length,
          ...("issuerCount" in strategy ? { distinctEligibleIssuers: strategy.issuerCount } : {}) }])),
    };
  });
  assert.equal(output.length, 8);
  assert.equal(new Set(output.map(({ id }) => id)).size, output.length);
  return {
    schemaVersion: 1, mode: "formation-only-market-portfolios", marketScopeSha256: sha256(scope),
    pilotPolicySha256: sha256(pilotPolicy), rankerSha256: sha256(readFileSync(
      new URL("./valuation-research-portfolio.ts", import.meta.url))),
    sourceCodeSha256: sha256(readFileSync(new URL(import.meta.url))),
    verifiedOriginalFormations: output.filter(({ disposition }) => disposition === "verified-original-weights").length,
    newlyWeightedFormations: output.filter(({ disposition }) => disposition === "new-formation-only-weights").length,
    eligibility: { minimumCloseNotionalUsd: common.decisionQuote.minNotionalVolumeUsd,
      minimumDistinctIssuersPerRank: common.ranking.standaloneMinimumIssuers },
    costsBps: { entry: common.wealth.entryBps, exit: common.wealth.exitBps, cashReinvestment: common.wealth.reinvestmentBps },
    formations: output,
  };
}

if (process.argv.length !== 3) throw new Error("Usage: valuation-research-market-portfolios.ts OUTPUT_JSON");
writeFileSync(process.argv[2], pretty(replay()), { flag: "wx" });
