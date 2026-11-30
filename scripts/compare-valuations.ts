import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLiveValuationInput } from "../src/data/live-valuation-inputs.ts";
import { buildSearchIndexEntry, type SearchIndexEntry } from "../src/data/search-index.ts";
import { evaluateValuationSnapshot, scenarioIrrLabel, scenarioPresetAssumptions,
  type CompanySnapshot, type ScenarioAssumptions } from "../src/lib/finance.ts";

const [snapshotPath, baselinePath, date] = process.argv.slice(2);
if (snapshotPath === "--manifest" && baselinePath) {
  compareFrozenSnapshot(baselinePath);
} else {
  compareLegacyIndex(snapshotPath, baselinePath, date);
}

function compareLegacyIndex(snapshotPath?: string, baselinePath?: string, date?: string) {
  const now = Date.parse(date?.length === 10 ? `${date}T21:00:00Z` : date ?? "");
  if (!snapshotPath || !baselinePath || !date || !Number.isFinite(now)) {
    throw new Error("Usage: pnpm audit:valuations --manifest <manifest.json> or <company-snapshots.json> <baseline-index.json> <YYYY-MM-DD>");
  }

  const snapshots = JSON.parse(readFileSync(snapshotPath, "utf8")) as CompanySnapshot[];
  const baselineRows = JSON.parse(readFileSync(baselinePath, "utf8")) as SearchIndexEntry[];
  const baseline = new Map(baselineRows.map((company) => [company.ticker, company]));

  if (baseline.size !== baselineRows.length || snapshots.length !== baseline.size ||
      new Set(snapshots.map((company) => company.ticker)).size !== baseline.size) {
    throw new Error("The baseline and company snapshots must contain the same unique ticker universe.");
  }

  const companies = snapshots.map((snapshot) => {
    const before = baseline.get(snapshot.ticker);
    if (!before || before.price !== snapshot.price || before.revenue !== snapshot.annuals.at(-1)?.revenue ||
        (before.priceAsOf ?? null) !== (snapshot.priceAsOf ?? null)) {
      throw new Error(`${snapshot.ticker} differs from the baseline, so a like-for-like comparison is unavailable.`);
    }
    const after = buildSearchIndexEntry(snapshot, now);
    return {
      ticker: snapshot.ticker,
      sector: snapshot.sector,
      quote: snapshot.price,
      quoteDate: snapshot.priceAsOf ?? null,
      financialPeriod: snapshot.annuals.at(-1)?.periodEndDate ?? null,
      beforeFairValue: before.fairValue ?? null,
      beforeUpsidePct: before.fairValueUpsidePct ?? null,
      afterFairValue: after.fairValue ?? null,
      afterUpsidePct: after.fairValueUpsidePct ?? null,
      bearBullRange: after.fairValueLow !== undefined && after.fairValueHigh !== undefined
        ? [after.fairValueLow, after.fairValueHigh] : null,
      assumptions: after.baseScenario ?? null,
      issue: after.fairValueIssue ?? null,
    };
  }).sort((a, b) => a.ticker.localeCompare(b.ticker));

  function summarize(values: (number | null)[]) {
    const valued = values.filter((value): value is number => value !== null);
    return {
      estimates: valued.length,
      withoutEstimate: values.length - valued.length,
      upsideAtLeast200Pct: valued.filter((value) => value >= 200).length,
      upsideAtLeast300Pct: valued.filter((value) => value >= 300).length,
      downsideAtLeast90Pct: valued.filter((value) => value <= -90).length,
      downside100Pct: valued.filter((value) => value === -100).length,
    };
  }

  const reasons = new Map<string, number>();
  for (const { issue } of companies) {
    if (issue) reasons.set(issue, (reasons.get(issue) ?? 0) + 1);
  }

  console.log(JSON.stringify({
    date,
    coverage: companies.length,
    before: summarize(companies.map((company) => company.beforeUpsidePct)),
    after: summarize(companies.map((company) => company.afterUpsidePct)),
    withheldReasons: Object.fromEntries(reasons),
    companies,
  }, null, 2));
}

interface ForecastRecord {
  route: string | null;
  earningsFallback?: boolean;
  assumptions: ScenarioAssumptions | null;
  withheldReason: string | null;
  fairValue: number | null;
  fairValueUpsidePct: number | null;
  irrPct: number | null;
  shareholderIrrPct: number | null;
}

function checkedBytes(path: string, expected: string) {
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error(`Research artifact hash mismatch: ${path}`);
  return bytes.toString("utf8");
}

function compareFrozenSnapshot(path: string) {
  const manifest = JSON.parse(readFileSync(path, "utf8")) as {
    createdAt: string;
    rows: number;
    inputs: { sha256: string };
    artifacts: Record<string, string>;
  };
  const now = Date.parse(manifest.createdAt);
  if (!Number.isFinite(now) || !/^[a-f0-9]{64}$/.test(manifest.inputs.sha256)) throw new Error("Invalid snapshot manifest.");
  const objects = new URL("../.valuation-backtest/snapshots/objects/", import.meta.url);
  const { companies } = JSON.parse(checkedBytes(
    resolve(fileURLToPath(objects), manifest.inputs.sha256), manifest.inputs.sha256,
  )) as { companies: CompanySnapshot[] };
  const ledger = checkedBytes(resolve(dirname(path), "forecasts.jsonl"), manifest.artifacts["forecasts.jsonl"])
    .trim().split("\n").map((line) => JSON.parse(line)) as Array<{
      securityId: string;
      checkout: ForecastRecord | null;
    }>;
  const previous = new Map(ledger.map(({ securityId, checkout }) => [securityId, checkout]));
  if (companies.length !== manifest.rows || previous.size !== manifest.rows || ledger.length !== manifest.rows) {
    throw new Error("Baseline ledger and input universe differ.");
  }
  const rows = companies.map((raw) => {
    const securityId = `${raw.exchange}:${raw.ticker}:${raw.cik}`;
    if (!previous.has(securityId)) throw new Error(`Missing or duplicated security: ${securityId}`);
    const before = previous.get(securityId) ?? null;
    previous.delete(securityId);
    if (!raw.annuals.length) return { securityId, before, after: null };
    const snapshot = resolveLiveValuationInput(raw);
    const { route, earningsFallback, defaults, base } = evaluateValuationSnapshot(snapshot, now);
    const { valuation, issue, projection } = base;
    const assumptions = scenarioPresetAssumptions(defaults.defaultLens, defaults, "base");
    return {
      securityId, before,
      after: {
        route, earningsFallback, assumptions, withheldReason: issue,
        fairValue: valuation?.fairValue ?? null,
        fairValueUpsidePct: valuation?.upsidePct ?? null,
        irrPct: projection?.irrPct ?? null,
        shareholderIrrPct: projection?.shareholderIrrPct ?? null,
        publishedReturnField: "irrPct",
        publishedReturnBasis: scenarioIrrLabel(defaults.defaultLens),
      },
    };
  });
  const count = (field: "before" | "after", metric: "fairValue" | "irrPct" | "shareholderIrrPct") =>
    rows.filter((row) => row[field]?.[metric] != null).length;
  console.log(JSON.stringify({
    asOf: manifest.createdAt, securities: rows.length,
    coverage: Object.fromEntries((["fairValue", "irrPct", "shareholderIrrPct"] as const)
      .map((metric) => [metric, { before: count("before", metric), after: count("after", metric) }])),
    companies: rows,
  }, null, 2));
}
