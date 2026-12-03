import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateValuationSnapshot } from "../src/lib/finance.ts";
import { readObservations } from "./valuation-backtest-metrics.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import {
  fairValueHorizons, marketAnchoredFairValue, projectFutureFairValue, scoreFutureFairValue,
} from "./valuation-research-future-fair-value.ts";

const archiveSha256 = "e502337448eae4bdc2da6518a90d904bdd416e90ce07eff1787154eb41d864e0";
const panelSha256 = "75f7fdf559265b6e72390c5d7b69cf0237c916b71e021559c5ec52450654de6e";

function readPanel(archive: string) {
  const bytes = readFileSync(archive);
  assert.equal(sha256(bytes), archiveSha256, "Only the recorded development archive is eligible.");
  const directory = mkdtempSync(join(tmpdir(), "amber-fair-value-history-"));
  try {
    const retained = join(directory, "development.tar.gz");
    writeFileSync(retained, bytes, { flag: "wx" });
    const input = execFileSync("tar", ["-xOf", retained, "panels/large.json"], { maxBuffer: 32 * 1024 * 1024 });
    assert.equal(sha256(input), panelSha256);
    return readObservations(JSON.parse(input.toString("utf8")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const [archive, ...extra] = process.argv.slice(2);
assert.ok(archive && !extra.length, "Supply the recorded development archive.");
const panel = readPanel(archive);
const eligible = panel.flatMap(({ formation, snapshot, results }) => {
  const latest = snapshot.annuals.at(-1)!;
  // The archived share count is diluted and reported in millions.
  const marketCap = snapshot.price * latest.dilutedShares;
  if (!(Number(latest.netIncome) > 0 && Number(latest.operatingIncome) > 0 && marketCap >= 10_000)) return [];
  const model = evaluateValuationSnapshot({ ...snapshot, marketCap }, Date.parse(`${snapshot.priceAsOf}T21:00:00Z`));
  if (model.route !== "operating") return [];
  return [{ formation, ticker: snapshot.ticker, issuerId: snapshot.cik || snapshot.ticker, marketCap,
    profitableOperator: true, formationClose: snapshot.price, model, results }];
});
const sample = [...Map.groupBy(eligible, ({ formation, issuerId }) => JSON.stringify([formation, issuerId])).values()]
  .map((group) => group.sort((a, b) => b.marketCap - a.marketCap || a.ticker.localeCompare(b.ticker))[0]);
const scored = scoreFutureFairValue(sample.map(({ model, results, ...row }) => {
  const incumbent = projectFutureFairValue(model.basis, model.defaults.defaultLens, model.base.projection);
  const candidate = marketAnchoredFairValue(incumbent, model.base.projection?.fairValueToday ?? null, row.formationClose);
  const observed = Object.fromEntries(fairValueHorizons.map((horizon) => {
    const growth = (results[horizon] as { priceGrowth?: number } | undefined)?.priceGrowth;
    return [horizon, typeof growth === "number" && Number.isFinite(growth) ? row.formationClose * growth : null];
  }));
  return { ...row, observed, incumbent, candidate };
}));
console.log(JSON.stringify({
  role: "legacy-development-price-lead-sensitivity",
  coverageLimit: "Historical endpoint share units and price source still require reconciliation; capitalization uses reported diluted shares.",
  archiveSha256, panelSha256, runtime: process.version, rows: sample.length, scored,
}, null, 2));
