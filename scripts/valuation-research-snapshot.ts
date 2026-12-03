import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";
import { resolveLiveValuationInput } from "../src/data/live-valuation-inputs.ts";
import type { AnnualFinancials, CompanySnapshot, ScenarioAssumptions } from "../src/lib/finance.ts";
import { selectTopFifth } from "./valuation-research-portfolio.ts";
import { loadProductInputs } from "./valuation-research-live-source.ts";
import { frozenDeployedProductInput } from "./valuation-research-deployed-replay.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const tracked = resolve(root, "research/valuation/snapshots");
const local = resolve(root, ".valuation-backtest/snapshots");
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const encode = (value: unknown) => JSON.stringify(value) + "\n";

function retain(bytes: string | Buffer) {
  const digest = sha256(bytes);
  const path = resolve(local, "objects", digest);
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, bytes, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || sha256(readFileSync(path)) !== digest) throw error;
  }
  return digest;
}

function sourceInventory(source: string, entries: string[]) {
  const files: Record<string, string> = {};
  function visit(file: string) {
    const key = relative(source, file);
    if (isAbsolute(key) || key.startsWith("../")) throw new Error(`Source dependency escapes capture root: ${key}`);
    if (Object.hasOwn(files, key)) return;
    const bytes = readFileSync(file);
    files[key] = retain(bytes);
    if (!/\.tsx?$/.test(key)) return;
    for (const { fileName } of ts.preProcessFile(bytes.toString("utf8"), true).importedFiles) {
      if (fileName.startsWith(".")) visit(resolve(dirname(file), fileName));
    }
  }
  for (const entry of entries) visit(resolve(source, entry));
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

type LiveIndex = {
  ticker: string;
  price?: number;
  priceAsOf?: string | null;
  lastFilingDate: string;
  fairValue?: number;
  fairValueUpsidePct?: number;
};

const finite = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function cashControl(company: Pick<CompanySnapshot, "price" | "annuals">, formationShares: number, formationRevenue: number) {
  const latest = company.annuals.at(-1);
  const fiscal = company.annuals.filter((row) => row.fiscalYear !== "TTM").slice(-3);
  const cashPerShare = (row: AnnualFinancials) => (row.operatingCashFlow - row.capex - row.sbc) / formationShares;
  const comparable = fiscal.length === 3 && fiscal.every((row, i) => {
    if (!(row.revenue > 0 && row.capex > 0)) return false;
    if (i === 0) return true;
    const gap = (Date.parse(row.periodEndDate ?? "") - Date.parse(fiscal[i - 1].periodEndDate ?? "")) / 86_400_000;
    return gap >= 330 && gap <= 400;
  });
  const persistent = latest && formationShares > 0 && latest.capex > 0 ? finite(cashPerShare(latest)) : null;
  const normalized = comparable && formationShares > 0 && formationRevenue > 0
    ? finite(fiscal.map((row) => cashPerShare(row) / row.revenue).sort((a, b) => a - b)[1] * formationRevenue) : null;
  const growth = 0.03;
  return {
    persistentCashPerShare: persistent,
    normalizedCashPerShare5: normalized === null ? null : finite(normalized * (1 + growth) ** 5),
    normalizedCashYieldReturnPct: normalized === null || !(company.price > 0) ? null
      : finite(100 * (normalized / company.price * (1 + growth) + growth)),
    flatReturnPct: 10,
  };
}

async function capture(id: string, deployment: string, deploySource: string) {
  const directory = resolve(tracked, id);
  if (existsSync(directory)) throw new Error(`Snapshot already exists: ${id}`);
  const createdAt = new Date().toISOString();
  const code = {
    captureScript: retain(readFileSync(fileURLToPath(import.meta.url))),
    checkoutHead: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    checkout: sourceInventory(resolve(root, "src"), ["data/search-index.ts"]),
    deployment: sourceInventory(deploySource, ["data/search-index.ts", "lib/market-price.ts"]),
    deployedProductSources: Object.fromEntries(["data/repository.ts", "components/ScenarioBuilder.tsx"]
      .map((file) => [file, retain(readFileSync(resolve(deploySource, file)))])),
  };
  const [deployed, deployedIndex, current, currentIndex, inputs, response] = await Promise.all([
    import(pathToFileURL(resolve(deploySource, "lib/finance.ts")).href) as Promise<typeof import("../src/lib/finance.ts")>,
    import(pathToFileURL(resolve(deploySource, "data/search-index.ts")).href) as Promise<typeof import("../src/data/search-index.ts")>,
    import("../src/lib/finance.ts"),
    import("../src/data/search-index.ts"),
    loadProductInputs(),
    fetch("https://amberstocks.com/api/search-index", { cache: "no-store" }),
  ]);
  if (!response.ok) throw new Error(`Live search index HTTP ${response.status}`);
  const responseBytes = Buffer.from(await response.arrayBuffer());
  const live = new Map((JSON.parse(responseBytes.toString("utf8")) as LiveIndex[]).map((row) => [row.ticker, row]));
  const vintage = new Set(inputs.companies.flatMap((company) => company.priceAsOf ? [company.priceAsOf] : []));
  const array = inputs.companies.map((company) => {
    const securityId = `${company.exchange}:${company.ticker}:${company.cik}`;
    const observed = live.get(company.ticker);
    live.delete(company.ticker);
    const identity = { securityId, issuerId: company.cik, ticker: company.ticker, quoteDate: company.priceAsOf ?? null };
    if (!company.annuals.length) {
      return { ...identity, deployed: null, checkout: null, cashControl: null, withholding: "no-financials" };
    }
    // The deployed DB index excludes annual balance fields and sends only the filing date.
    const deployedInput = frozenDeployedProductInput(company);
    const index = deployedIndex.buildSearchIndexEntry(deployedInput, Date.parse(createdAt));
    const deployedAssumptions = index.baseScenario;
    const deployedProjection = deployedAssumptions
      ? deployed.computeScenarioProjection(index.scenarioBasis, deployedAssumptions) : null;
    const research = currentIndex.buildSearchIndexEntry(company, Date.parse(createdAt));
    const reconciled = resolveLiveValuationInput(company);
    const defaults = current.getScenarioDefaults(reconciled, research.scenarioBasis);
    const assumptions: ScenarioAssumptions = research.baseScenario ??
      current.scenarioPresetAssumptions(defaults.defaultLens, defaults, "base");
    const projection = research.baseScenario ? current.computeScenarioProjection(research.scenarioBasis, assumptions) : null;
    return {
      ...identity,
      lastFiling: company.lastFiling.date,
      quote: company.price,
      deployed: {
        route: index.scenarioBasis.equityLensOnly ? "financial" : "operating",
        assumptions: deployedAssumptions ?? null,
        withheldReason: deployedProjection ? null : "legacy-projection-unavailable",
        fairValue: finite(index.fairValue),
        fairValueUpsidePct: finite(index.fairValueUpsidePct),
        irrPct: finite(deployedProjection?.irrPct),
        shareholderIrrPct: finite(deployedProjection?.shareholderIrrPct),
        publishedReturnField: "irrPct",
        publishedReturnPct: finite(deployedProjection?.irrPct),
        liveIndexMatched: observed != null && observed.price === index.price &&
          (observed.priceAsOf ?? null) === (index.priceAsOf ?? null) && observed.lastFilingDate === index.lastFilingDate &&
          finite(observed.fairValue) === finite(index.fairValue) &&
          finite(observed.fairValueUpsidePct) === finite(index.fairValueUpsidePct),
        liveIndexFairValue: finite(observed?.fairValue),
        liveIndexFairValueUpsidePct: finite(observed?.fairValueUpsidePct),
      },
      checkout: {
        route: research.valuationBusiness ?? null,
        earningsFallback: research.scenarioBasis.model?.earningsFallback ?? false,
        assumptions, withheldReason: research.fairValueIssue ?? null,
        fairValue: finite(research.fairValue),
        fairValueUpsidePct: finite(research.fairValueUpsidePct),
        irrPct: finite(projection?.irrPct),
        shareholderIrrPct: finite(projection?.shareholderIrrPct),
        publishedReturnField: "irrPct",
        publishedReturnPct: finite(projection?.irrPct),
      },
      cashControl: cashControl(reconciled, research.scenarioBasis.dilutedShares, research.scenarioBasis.revenue),
    };
  });
  const rank = (score: (row: (typeof array)[number]) => number | null) => selectTopFifth(array.map((row) => ({
    securityId: row.securityId, issuerId: row.issuerId, score: score(row),
  })));
  const strategies = {
    deployedFairValueGap: rank((r) => r.deployed?.fairValueUpsidePct ?? null),
    checkoutFairValueGap: rank((r) => r.checkout?.fairValueUpsidePct ?? null),
    checkoutShareholderReturn: rank((r) => (r.checkout?.assumptions.lens === "pe" || r.checkout?.assumptions.lens === "ffo"
      ? r.checkout.irrPct : r.checkout?.shareholderIrrPct) ?? null),
    normalizedCashYield: rank((r) => r.checkout?.route === "operating" ? r.cashControl?.normalizedCashYieldReturnPct ?? null : null),
  };
  const forecasts = array.map(encode).join("");
  const portfolios = encode(strategies);
  const manifest = {
    schemaVersion: 1,
    id, createdAt, runtime: process.version, deployment,
    purpose: "pre-repair product record",
    prospective: false,
    portfolioPolicy: "Descriptive selections at capture using the product roster and available quotes. Listed classes rank separately. Top fifth rounds up, with ties sharing cutoff weight.",
    quoteTimestampPolicy: "Source records session dates only, with no verified intraday timestamp. Quotes include mixed session dates.",
    inputs: { source: inputs.provenance, sha256: retain(encode(inputs)), quoteDates: [...vintage].sort() },
    deployedIndex: {
      sha256: retain(responseBytes), responseDate: response.headers.get("date"),
      reconstructedMatches: array.filter((r) => r.deployed?.liveIndexMatched).length,
      publicOnlyTickers: [...live.keys()].sort(),
    },
    rows: array.length,
    code,
    artifacts: {
      "forecasts.jsonl": sha256(forecasts),
      "portfolios.json": sha256(portfolios),
    },
  };
  mkdirSync(tracked, { recursive: true });
  mkdirSync(directory);
  writeFileSync(resolve(directory, "forecasts.jsonl"), forecasts, { flag: "wx" });
  writeFileSync(resolve(directory, "portfolios.json"), portfolios, { flag: "wx" });
  writeFileSync(resolve(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  console.log(`${id}: ${array.length} forecasts, ${manifest.deployedIndex.reconstructedMatches} live index matches`);
}

const { values } = parseArgs({
  options: { id: { type: "string" }, deployment: { type: "string" }, "deploy-source": { type: "string" } },
});
if (!values.id || !/^[a-z0-9][a-z0-9-]*$/.test(values.id) || !values.deployment || !values["deploy-source"]) {
  throw new Error("Use --id <snapshot-id> --deployment <Vercel deployment ID> --deploy-source <frozen deployed src>.");
}
await capture(values.id, values.deployment, resolve(values["deploy-source"]));
