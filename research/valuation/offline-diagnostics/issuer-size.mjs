import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const [checkout, archive] = process.argv.slice(2);
if (process.argv.length !== 4)
  throw new Error("Usage: node issuer-size.mjs checkout archive");
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { evaluateValuationSnapshot } = await import(
  pathToFileURL(resolve(checkout, "src/lib/finance.ts")).href
);
const { readObservations } = await import(
  pathToFileURL(resolve(checkout, "scripts/valuation-backtest-metrics.ts")).href
);
const { sha256 } = await import(
  pathToFileURL(
    resolve(checkout, "scripts/valuation-research-engine-archive.ts"),
  ).href
);
const {
  fairValueHorizons,
  marketAnchoredFairValue,
  projectFutureFairValue,
  scoreFutureFairValue,
} = await import(
  pathToFileURL(
    resolve(checkout, "scripts/valuation-research-future-fair-value.ts"),
  ).href
);

const archiveSha256 =
  "e502337448eae4bdc2da6518a90d904bdd416e90ce07eff1787154eb41d864e0";
const panelSha256 =
  "75f7fdf559265b6e72390c5d7b69cf0237c916b71e021559c5ec52450654de6e";

function readPanel(archive) {
  const bytes = readFileSync(archive);
  assert.equal(
    sha256(bytes),
    archiveSha256,
    "Only the recorded development archive is eligible.",
  );
  const directory = mkdtempSync(join(tmpdir(), "amber-fair-value-history-"));
  try {
    const retained = join(directory, "development.tar.gz");
    writeFileSync(retained, bytes, { flag: "wx" });
    const input = execFileSync("tar", ["-xOf", retained, "panels/large.json"], {
      maxBuffer: 32 * 1024 * 1024,
    });
    assert.equal(sha256(input), panelSha256);
    return readObservations(JSON.parse(input.toString("utf8")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const panel = readPanel(archive);
const eligible = panel.flatMap(({ formation, snapshot, results }) => {
  const latest = snapshot.annuals.at(-1);
  // The archived share count is diluted and reported in millions.
  const marketCap = snapshot.price * latest.dilutedShares;
  if (
    !(
      Number(latest.netIncome) > 0 &&
      Number(latest.operatingIncome) > 0 &&
      marketCap >= 10_000
    )
  )
    return [];
  const model = evaluateValuationSnapshot(
    { ...snapshot, marketCap },
    Date.parse(`${snapshot.priceAsOf}T21:00:00Z`),
  );
  if (model.route !== "operating") return [];
  return [
    {
      formation,
      ticker: snapshot.ticker,
      issuerId: snapshot.cik || snapshot.ticker,
      marketCap,
      profitableOperator: true,
      formationClose: snapshot.price,
      model,
      results,
    },
  ];
});
const sample = [
  ...Map.groupBy(eligible, ({ formation, issuerId }) =>
    JSON.stringify([formation, issuerId]),
  ).values(),
].map(
  (group) =>
    group.sort(
      (a, b) => b.marketCap - a.marketCap || a.ticker.localeCompare(b.ticker),
    )[0],
);
const observations = sample.map(({ model, results, ...row }) => {
  const incumbent = projectFutureFairValue(
    model.basis,
    model.defaults.defaultLens,
    model.base.projection,
  );
  const candidate = marketAnchoredFairValue(
    incumbent,
    model.base.projection?.fairValueToday ?? null,
    row.formationClose,
  );
  const observed = Object.fromEntries(
    fairValueHorizons.map((horizon) => {
      const growth = results[horizon]?.priceGrowth;
      return [
        horizon,
        typeof growth === "number" && Number.isFinite(growth)
          ? row.formationClose * growth
          : null,
      ];
    }),
  );
  return { ...row, observed, incumbent, candidate };
});
const scored = scoreFutureFairValue(observations);
const top = new Set(
  [...Map.groupBy(observations, ({ formation }) => formation).values()].flatMap(
    (rows) =>
      rows
        .toSorted(
          (a, b) =>
            b.marketCap - a.marketCap || a.issuerId.localeCompare(b.issuerId),
        )
        .slice(0, 10),
  ),
);
function summary(rows) {
  const score = scoreFutureFairValue(rows);
  return score.map((item) => {
    const mature = item.formations.filter((formation) => formation.paired > 0);
    const matureDates = new Set(mature.map(({ formation }) => formation));
    const valid = (value) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0;
    const pairs = rows.filter(
      (row) =>
        matureDates.has(row.formation) &&
        valid(row.observed[item.horizon]) &&
        valid(row.incumbent[item.horizon]) &&
        valid(row.candidate[item.horizon]),
    );
    const capEligible = mature.reduce(
      (sum, row) => sum + row.eligibleMarketCap,
      0,
    );
    const capMatched = mature.reduce(
      (sum, row) => sum + row.matchedMarketCap,
      0,
    );
    return {
      horizon: item.horizon,
      dates: mature.length,
      pairedObservations: pairs.length,
      distinctIssuers: new Set(pairs.map(({ issuerId }) => issuerId)).size,
      eligible: mature.reduce((sum, row) => sum + row.eligible, 0),
      matchedCapPct: capEligible ? (capMatched * 100) / capEligible : null,
      incumbent: item.incumbentMaePp,
      anchored: item.candidateMaePp,
      flat: item.unchangedPriceMaePp,
      datesAnchoredBeatsIncumbent: mature.filter(
        (s) => s.candidateMaePp < s.incumbentMaePp,
      ).length,
      datesAnchoredBeatsFlat: mature.filter(
        (s) => s.candidateMaePp < s.unchangedPriceMaePp,
      ).length,
      formations: mature,
    };
  });
}
const breakdowns = {
  all: summary(observations),
  cap10to50b: summary(
    observations.filter(({ marketCap }) => marketCap < 50_000),
  ),
  cap50to100b: summary(
    observations.filter(
      ({ marketCap }) => marketCap >= 50_000 && marketCap < 100_000,
    ),
  ),
  cap100bPlus: summary(
    observations.filter(({ marketCap }) => marketCap >= 100_000),
  ),
  top10PerFormation: summary(observations.filter((row) => top.has(row))),
  dates2017to2019: summary(
    observations.filter(({ formation }) => formation < "2020-01-01"),
  ),
  dates2020to2023: summary(
    observations.filter(({ formation }) => formation >= "2020-01-01"),
  ),
  cap100b2017to2019: summary(
    observations.filter(
      ({ marketCap, formation }) =>
        marketCap >= 100_000 && formation < "2020-01-01",
    ),
  ),
  cap100b2020to2023: summary(
    observations.filter(
      ({ marketCap, formation }) =>
        marketCap >= 100_000 && formation >= "2020-01-01",
    ),
  ),
  top10_2017to2019: summary(
    observations.filter((row) => top.has(row) && row.formation < "2020-01-01"),
  ),
  top10_2020to2023: summary(
    observations.filter((row) => top.has(row) && row.formation >= "2020-01-01"),
  ),
};
console.log(
  JSON.stringify(
    {
      role: "legacy-development-price-lead-sensitivity",
      coverageLimit:
        "Historical endpoint share units and price source still require reconciliation; capitalization uses reported diluted shares.",
      archiveSha256,
      panelSha256,
      runtime: process.version,
      rows: sample.length,
      scored,
      breakdowns,
    },
    null,
    2,
  ),
);
