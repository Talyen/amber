import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadHostedSource, restoreHostedSourceFiles } from "./valuation-research-hosted-source.ts";
import { outcomeCohorts } from "./valuation-research-company-outcome-cohorts.ts";
import { compareReplayJson } from "./valuation-research-replay-comparison.ts";

type Objects = Record<string, string>;
type Receipt = {
  objects: Objects;
  inputs: Objects;
  developmentInputs: Objects;
  historicalFiveYearRehearsal: { objects: Objects };
};

const root = fileURLToPath(new URL("../", import.meta.url));
const research = join(root, "research", "valuation");
const python = process.env.VALUATION_PYTHON ?? "python3";
const { values } = parseArgs({ options: {
  "archive-inventory": { type: "boolean" }, "export-cache": { type: "string" }, "export-forecast-cache": { type: "string" },
} });
assert.ok([values["archive-inventory"], values["export-cache"], values["export-forecast-cache"]].filter(Boolean).length <= 1,
  "Select one archive operation.");

function receipt(name: string): Receipt {
  return JSON.parse(readFileSync(join(research, `fair-value-${name}.json`), "utf8")) as Receipt;
}

function expected(name: string) {
  return join(research, `fair-value-${name}.json`);
}

function restoreEntry(folder: string, entries: Objects) {
  return Object.entries(entries).map(([name, digest]) => ({ path: join(folder, name), digest }));
}

function runPython(args: string[]) {
  return execFileSync(python, ["-B", ...args], { cwd: root, maxBuffer: 4 * 1024 * 1024 });
}

function unpack(bundle: string, destination: string) {
  mkdirSync(destination, { recursive: true });
  runPython([
    "-c",
    "import sys, tarfile\nwith tarfile.open(sys.argv[1], 'r:gz') as t: t.extractall(sys.argv[2], filter='data')",
    bundle,
    destination,
  ]);
}

const roundoffByReplay = new Map<string, number>();
let verifiedReplays = 0;

function checkReplay(name: string, result: Buffer, comparison: string) {
  const expected = readFileSync(comparison);
  if (!result.equals(expected)) {
    try {
      const roundoff = compareReplayJson(JSON.parse(result.toString("utf8")), JSON.parse(expected.toString("utf8")));
      roundoffByReplay.set(name, (roundoffByReplay.get(name) ?? 0) + roundoff);
    } catch (error) {
      throw new Error(`The ${name} replay differs from its recorded artifact.`, { cause: error });
    }
  }
  verifiedReplays++;
}

function replay(name: string, args: string[], comparison: string) {
  checkReplay(name, runPython([join(root, "scripts", `valuation-research-${name}.py`), ...args]), comparison);
}

async function exportCache(destination: string, models: string[]) {
  const forecasts = outcomeCohorts.flatMap(cohort => JSON.parse(execFileSync(process.execPath, [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    join(root, "scripts", "valuation-research-company-outcomes.ts"), cohort, "--forecast-inventory",
  ], { cwd: root, encoding: "utf8" })) as string[]);
  const digests = [...new Set([...models, ...forecasts])].sort();
  const output = resolve(destination);
  mkdirSync(output, { mode: 0o700 });
  process.env.AMBER_RESEARCH_ARCHIVE_MODE = "offline";
  try {
    const objects = [];
    for (const sha256 of digests) {
      const data = await loadHostedSource(sha256);
      writeFileSync(join(output, sha256), data, { flag: "wx", mode: 0o600 });
      objects.push({ sha256, bytes: data.length });
    }
    const manifest = { schemaVersion: 1, modelObjects: models.length, forecastCohorts: outcomeCohorts, objects };
    writeFileSync(join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    const purpose = models.length ? "the full model replay and all six forecast preflights" : "all six forecast preflights";
    console.log(`Exported ${objects.length} verified objects for ${purpose}.`);
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

async function verify() {
  const scratch = mkdtempSync(join(tmpdir(), "amber-model-replay-"));
  try {
    const capped = join(scratch, "capped");
    const march = join(scratch, "march-2020");
    const december = join(scratch, "december-2021");
    const december2023 = join(scratch, "december-2023");
    const june2022 = join(scratch, "june-2022");
    const january = join(scratch, "january-2020");
    const june = join(scratch, "june-2021");
    const decemberPrices = join(scratch, "december-prices");
    const older = join(scratch, "older");
    const september2007 = join(scratch, "september-2007-three-year");
    const december2001 = join(scratch, "december-2001-seven-year");
    const bulkWiki = join(scratch, "bulk-wiki-coverage");
    const september2005 = join(scratch, "september-2005");
    const september2002 = join(scratch, "september-2002-three-year");
    const september1998 = join(scratch, "september-1998");
    const december1996Five = join(scratch, "december-1996-five-year");
    const sevenYearLevelAnchor = join(scratch, "seven-year-level-anchor");
    const september2012 = join(scratch, "september-2012");
    const december2000Five = join(scratch, "december-2000-five-year");
    const crisis = join(scratch, "crisis");
    const drivers = join(scratch, "drivers");
    const durable = join(scratch, "durable-earnings");
    const convergence = join(scratch, "multiple-convergence");
    const market = join(scratch, "market-cape");
    const adaptive = join(scratch, "adaptive-style");
    const earningsErrors = join(scratch, "broad-earnings-errors");
    const forwardStyles = join(scratch, "forward-styles");
    const reinvestment = join(scratch, "reinvestment-forecast");
    const paired = join(scratch, "paired-horizons");
    const treasury = join(scratch, "treasury-reference");
    const wealthSensitivity = join(scratch, "company-wealth-sensitivity");
    const acceleration = join(scratch, "operating-acceleration");
    const enterprise = join(scratch, "enterprise-multiple");
    const horizonCap = join(scratch, "horizon-cap");
    const ownMultiple = join(scratch, "own-multiple");
    const formationCoverage = join(scratch, "formation-coverage");
    const recoveryBalance = join(scratch, "recover-balance");
    const trailingMultiple = join(scratch, "trailing-multiple");
    const gaapEarnings = join(scratch, "gaap-earnings");
    const trailingGrowth = join(scratch, "trailing-growth");
    const growthScenarios = join(scratch, "growth-scenarios");
    const companyErrorAttribution = join(scratch, "company-error-attribution");
    const challengerErrorAttribution = join(scratch, "challenger-error-attribution");
    const companyIndustryErrors = join(scratch, "company-industry-errors");
    const industryBlend = join(scratch, "industry-blend");
    const marginPersistence = join(scratch, "margin-persistence");
    const marginLevel = join(scratch, "margin-level");
    const incrementalMargin = join(scratch, "incremental-margin");
    const operatingLeverage = join(scratch, "operating-leverage");
    const operatingGrowthDuration = join(scratch, "operating-growth-duration");
    const companySweep = join(scratch, "company-sweep");
    const modelSweep = join(scratch, "model-sweep");
    const largestCompanies = join(scratch, "largest-company");
    const capitalUpsideShortlist = join(scratch, "capital-upside-shortlist");
    const operatingShortlist = join(scratch, "operating-shortlist");
    const stressTriage = join(scratch, "shortlist-stress-triage");
    const profitabilityPremium = join(scratch, "profitability-premium");
    const methodCoverage = join(scratch, "method-coverage");
    const nvidiaFiling = join(scratch, "nvidia-filing-audit");
    const trailingSales = join(scratch, "shortlist-trailing-sales");
    const caps = receipt("capped-transfer-receipt");
    const mar = receipt("broad-march-2020-freeze");
    const dec = receipt("broad-december-2021-freeze");
    const dec2023 = receipt("broad-december-2023-freeze");
    const jun2022 = receipt("broad-june-2022-freeze");
    const jun2022Earnings = receipt("company-earnings-2022-06-30-receipt");
    const companyEarnings = receipt("company-earnings-receipt");
    const jan = receipt("broad-january-2020-freeze");
    const jun = receipt("broad-june-2021-freeze");
    const janRehearsal = receipt("broad-january-2020-five-year-rehearsal");
    const junRehearsal = receipt("broad-june-2021-five-year-rehearsal");
    const junAudit = receipt("broad-june-2021-price-audit");
    const decPrices = receipt("broad-december-2021-rehearsal");
    const old = receipt("seven-year-diluted-shares-receipt");
    const september2007Study = receipt("september-2007-three-year-receipt");
    const september2007FundMarks = receipt("september-2007-fund-marks-receipt");
    const december2001Freeze = receipt("december-2001-seven-year-freeze");
    const bulkWikiCoverage = receipt("bulk-wiki-coverage-receipt");
    const september2005Freeze = receipt("september-2005-freeze");
    const september2005Score = receipt("september-2005-score-receipt");
    const september2005ThreeYear = receipt("september-2005-three-year-receipt");
    const september2003FiveYear = receipt("september-2003-five-year-receipt") as Receipt & {
      outcomeArchiveSha256: string;
    };
    assert.equal(september2005ThreeYear.objects["2008-funds.tar.gz"], september2003FiveYear.outcomeArchiveSha256);
    const september1998Freeze = receipt("september-1998-seven-year-freeze");
    const september1998Score = receipt("september-1998-seven-year-receipt") as Receipt & { marketRegistrationSha256: string };
    const sevenYearLevelAnchorStudy = receipt("seven-year-level-anchor-receipt");
    const september2012Freeze = receipt("september-2012-seven-year-freeze");
    const december2000FiveStudy = receipt("december-2000-five-year-receipt");
    const december1996FiveStudy = receipt("december-1996-five-year-receipt");
    const december1996Freeze = receipt("december-1996-seven-year-freeze");
    const crisisStudy = receipt("crisis-seven-year-receipt");
    const september2002Study = receipt("september-2002-three-year-receipt") as Receipt & { forecastSha256: string };
    const september2002FiveStudy = receipt("september-2002-five-year-receipt");
    assert.equal(september2007Study.inputs["2007-funds.tar.gz"], september2002FiveStudy.objects["terminal-funds.tar.gz"]);
    assert.equal(september2007Study.inputs["2010-market.tar.gz"], september2005Score.objects["2005-market.tar.gz"]);
    const driverStudy = receipt("broad-value-drivers-receipt");
    const durableStudy = receipt("durable-earnings-freeze");
    const convergenceStudy = receipt("multiple-convergence-freeze");
    const marketStudy = receipt("market-cape-receipt");
    const style = receipt("broad-adaptive-style-receipt");
    const earned = receipt("broad-earnings-errors-receipt");
    const operatingHurdle = receipt("operating-hurdle-receipt");
    const forwardStyle = receipt("forward-style-receipt");
    const shortlistStress = receipt("shortlist-stress-receipt");
    const rangeDispersion = receipt("range-dispersion-receipt");
    const valuationFamily = receipt("valuation-family-receipt") as Receipt & { frozenAtUtc: string };
    const reinvestmentStudy = receipt("reinvestment-forecast-receipt");
    const pairedStudy = receipt("paired-horizons-receipt");
    const treasuryStudy = receipt("treasury-reference-receipt");
    const wealthStudy = receipt("company-wealth-sensitivity-receipt");
    const accelerationStudy = receipt("operating-acceleration-receipt");
    const enterpriseStudy = receipt("enterprise-multiple-receipt");
    const enterpriseAnnualStudy = receipt("enterprise-multiple-annual-receipt");
    const horizonCapStudy = receipt("horizon-cap-receipt");
    const ownMultipleStudy = receipt("own-multiple-receipt");
    const recoveryBalanceStudy = receipt("recover-balance-receipt");
    const trailingMultipleStudy = receipt("trailing-multiple-receipt");
    const gaapEarningsStudy = receipt("gaap-earnings-receipt");
    const trailingGrowthStudy = receipt("trailing-growth-receipt");
    const growthScenariosStudy = receipt("growth-scenarios-receipt");
    const companyErrorAttributionStudy = receipt("company-error-attribution-receipt");
    const challengerErrorAttributionStudy = receipt("challenger-error-attribution-receipt");
    const companyIndustryErrorsStudy = receipt("company-industry-errors-receipt");
    const industryBlendStudy = receipt("industry-blend-receipt");
    const marginPersistenceStudy = receipt("margin-persistence-receipt");
    const marginLevelStudy = receipt("margin-level-receipt");
    const incrementalMarginStudy = receipt("incremental-margin-receipt");
    const operatingLeverageStudy = receipt("operating-leverage-receipt");
    const operatingGrowthDurationStudy = receipt("operating-growth-duration-receipt");
    const companySweepStudy = receipt("company-sweep-receipt");
    const rankingStudy = receipt("company-ranking-concordance-receipt");
    const modelSweepStudy = receipt("model-sweep-receipt");
    const largestCompanyStudy = receipt("largest-company-receipt");
    const capitalUpsideShortlistStudy = receipt("capital-upside-shortlist-receipt");
    const operatingShortlistStudy = receipt("operating-shortlist-receipt");
    const stressTriageStudy = receipt("shortlist-stress-triage-receipt");
    const profitabilityPremiumStudy = receipt("profitability-premium-receipt");
    const methodCoverageStudy = receipt("method-coverage-receipt");
    const nvidiaFilingStudy = receipt("nvidia-filing-audit-receipt");
    const trailingSalesStudy = receipt("shortlist-trailing-sales-receipt");
    const formationCoverageRegistration = expected("formation-coverage-registration");
    const { preFormationSplits } = JSON.parse(readFileSync(formationCoverageRegistration, "utf8")) as {
      preFormationSplits: { file: string; sha256: string }[];
    };
    const styleRegistration = JSON.parse(readFileSync(expected("broad-adaptive-style-registration"), "utf8")) as {
      cohorts: Record<string, { files: Objects }>;
    };
    const entries = [
      ...restoreEntry(capped, { ...caps.inputs, ...caps.objects }),
      ...restoreEntry(join(capped, "broad"), caps.developmentInputs),
      ...restoreEntry(march, {
        "forecast.json": mar.objects["forecast.json"],
        "financials.json": mar.objects["financials.json"],
        "markets.tar.gz": mar.historicalFiveYearRehearsal.objects["markets.tar.gz"],
        "five-year-rehearsal.json": mar.historicalFiveYearRehearsal.objects["five-year-rehearsal.json"],
      }),
      ...restoreEntry(december, { "forecast.json": dec.objects["forecast.json"], "financials.json": dec.objects["financials.json"] }),
      ...restoreEntry(december2023, { ...dec2023.objects, ...companyEarnings.objects }),
      ...restoreEntry(june2022, { ...jun2022.objects, ...jun2022Earnings.objects }),
      ...restoreEntry(january, { "forecast.json": jan.objects["forecast.json"], "financials.json": jan.objects["financials.json"],
        "score.json": janRehearsal.objects["score.json"], "price-packet.tar.gz": janRehearsal.objects["price-packet.tar.gz"] }),
      ...restoreEntry(june, { "forecast.json": jun.objects["forecast.json"], "financials.json": jun.objects["financials.json"],
        "score.json": junRehearsal.objects["score.json"], "price-packet.tar.gz": junRehearsal.objects["price-packet.tar.gz"],
        ...junAudit.objects }),
      ...restoreEntry(decemberPrices, decPrices.objects),
      ...restoreEntry(older, { "report.json": old.objects["report.json"], "^GSPC.json": old.objects["^GSPC.json"],
        "freeze.json": old.objects["freeze.json"] }),
      ...restoreEntry(september2007, september2007Study.objects),
      ...restoreEntry(september2007, september2007FundMarks.objects),
      ...restoreEntry(december2001, december2001Freeze.objects),
      ...restoreEntry(bulkWiki, bulkWikiCoverage.objects),
      ...restoreEntry(september2005, september2005Freeze.objects),
      ...restoreEntry(september2005, september2005Score.objects),
      ...restoreEntry(september2005, september2005ThreeYear.objects),
      ...restoreEntry(september1998, { ...september1998Freeze.objects, ...september1998Score.objects }),
      ...restoreEntry(sevenYearLevelAnchor, sevenYearLevelAnchorStudy.objects),
      ...restoreEntry(september2012, {
        "prepared.json": september2012Freeze.objects["prepared.json"],
        "forecasts.json": september2012Freeze.objects["forecasts.json"],
      }),
      ...restoreEntry(december2000Five, { ...december2000FiveStudy.inputs, ...december2000FiveStudy.objects }),
      ...restoreEntry(december1996Five, { ...december1996FiveStudy.objects, "forecast.json": december1996Freeze.objects["forecast.json"] }),
      ...restoreEntry(crisis, { "forecast.json": crisisStudy.objects["forecast.json"], "score.json": crisisStudy.objects["score.json"] }),
      ...restoreEntry(september2002, {
        "formation-filings.tar.gz": crisisStudy.objects["formation-filings.tar.gz"],
        "outcome-market.tar.gz": crisisStudy.objects["outcome-market.tar.gz"],
        ...september2002Study.objects, ...september2002FiveStudy.objects,
      }),
      ...restoreEntry(drivers, driverStudy.objects),
      ...restoreEntry(durable, durableStudy.objects),
      ...restoreEntry(convergence, convergenceStudy.objects),
      ...restoreEntry(market, { "shiller.xls": marketStudy.objects["shiller.xls"] }),
      ...restoreEntry(adaptive, style.objects),
      ...restoreEntry(earningsErrors, { ...earned.objects, ...operatingHurdle.objects }),
      ...restoreEntry(forwardStyles, { ...forwardStyle.objects, ...valuationFamily.objects, ...shortlistStress.objects,
        ...rangeDispersion.objects }),
      ...restoreEntry(reinvestment, reinvestmentStudy.objects),
      ...restoreEntry(paired, pairedStudy.objects),
      ...restoreEntry(treasury, treasuryStudy.objects),
      ...restoreEntry(wealthSensitivity, wealthStudy.objects),
      ...restoreEntry(acceleration, accelerationStudy.objects),
      ...restoreEntry(enterprise, enterpriseStudy.objects),
      ...restoreEntry(join(enterprise, "annual"), enterpriseAnnualStudy.objects),
      ...restoreEntry(horizonCap, horizonCapStudy.objects),
      ...restoreEntry(ownMultiple, ownMultipleStudy.objects),
      ...restoreEntry(recoveryBalance, recoveryBalanceStudy.objects),
      ...restoreEntry(trailingMultiple, trailingMultipleStudy.objects),
      ...restoreEntry(gaapEarnings, gaapEarningsStudy.objects),
      ...restoreEntry(trailingGrowth, trailingGrowthStudy.objects),
      ...restoreEntry(growthScenarios, growthScenariosStudy.objects),
      ...restoreEntry(companyErrorAttribution, companyErrorAttributionStudy.objects),
      ...restoreEntry(challengerErrorAttribution, challengerErrorAttributionStudy.objects),
      ...restoreEntry(companyIndustryErrors, companyIndustryErrorsStudy.objects),
      ...restoreEntry(industryBlend, industryBlendStudy.objects),
      ...restoreEntry(marginPersistence, marginPersistenceStudy.objects),
      ...restoreEntry(marginLevel, marginLevelStudy.objects),
      ...restoreEntry(incrementalMargin, incrementalMarginStudy.objects),
      ...restoreEntry(operatingLeverage, operatingLeverageStudy.objects),
      ...restoreEntry(operatingGrowthDuration, operatingGrowthDurationStudy.objects),
      ...restoreEntry(companySweep, companySweepStudy.objects),
      ...restoreEntry(companySweep, rankingStudy.objects),
      ...restoreEntry(modelSweep, modelSweepStudy.objects),
      ...restoreEntry(largestCompanies, largestCompanyStudy.objects),
      ...restoreEntry(capitalUpsideShortlist, capitalUpsideShortlistStudy.objects),
      ...restoreEntry(operatingShortlist, operatingShortlistStudy.objects),
      ...restoreEntry(stressTriage, stressTriageStudy.objects),
      ...restoreEntry(profitabilityPremium, profitabilityPremiumStudy.objects),
      ...restoreEntry(methodCoverage, methodCoverageStudy.objects),
      ...restoreEntry(nvidiaFiling, nvidiaFilingStudy.objects),
      ...restoreEntry(trailingSales, trailingSalesStudy.objects),
      ...preFormationSplits.map(({ file, sha256 }) => ({ path: join(formationCoverage, file), digest: sha256 })),
      ...Object.entries(styleRegistration.cohorts).flatMap(([name, cohort]) => {
        const files = Object.fromEntries(Object.entries(cohort.files).filter(([file]) => file !== "sp500.csv"));
        return restoreEntry(join(adaptive, name), files);
      }),
    ];
    const objects = [...new Set(entries.map(entry => entry.digest))];
    if (values["archive-inventory"]) {
      console.log(JSON.stringify(objects.toSorted(), null, 2));
      return;
    }
    if (values["export-cache"]) {
      await exportCache(values["export-cache"], objects);
      return;
    }
    runPython(["-c", "import numpy, lxml, xlrd, tarfile; assert hasattr(tarfile, 'data_filter')"]);
    process.env.AMBER_RESEARCH_ARCHIVE_MODE ??= "offline";
    await restoreHostedSourceFiles(entries);

    unpack(join(march, "markets.tar.gz"), join(march, "market"));
    unpack(join(decemberPrices, "market.tar.gz"), decemberPrices);
    unpack(join(january, "price-packet.tar.gz"), join(january, "market"));
    unpack(join(june, "price-packet.tar.gz"), join(june, "market"));
    unpack(join(june, "class-evidence.tar.gz"), join(june, "class-evidence"));
    for (const [name, folder] of [["january-2020", january], ["march-2020", march], ["june-2021", june]]) {
      copyFileSync(join(folder, "market", "sp500.csv"), join(adaptive, name, "sp500.csv"));
    }
    for (const file of Object.keys(style.objects).filter(name => name.endsWith(".tar.gz"))) {
      unpack(join(adaptive, file), join(adaptive, "raw"));
    }
    for (const file of Object.keys(driverStudy.objects).filter(name => name.endsWith(".tar.gz"))) {
      unpack(join(drivers, file), drivers);
    }
    unpack(join(durable, "new-sources.tar.gz"), durable);

    const comparisonArgs = [capped, march, older, crisis];
    const formation2005 = join(september2005, "formation");
    const market2005 = join(september2005, "market");
    for (const file of Object.keys(september2005Freeze.objects).filter(name => name.endsWith(".tar.gz"))) {
      unpack(join(september2005, file), formation2005);
    }
    for (const file of Object.keys(september2005Freeze.objects).filter(name => name.endsWith(".zip"))) {
      copyFileSync(join(september2005, file), join(formation2005, file));
    }
    unpack(join(september2005, "2005-market.tar.gz"), market2005);
    const forecast2005 = join(september2005, "forecast.json");
    const initial2005 = join(september2005, "initial-forecast.json");
    assert.deepEqual(JSON.parse(readFileSync(forecast2005, "utf8")).included,
      JSON.parse(readFileSync(initial2005, "utf8")).included);
    replay("september-2005", ["freeze", formation2005], forecast2005);
    replay("september-2005", ["score", forecast2005, market2005, "--archived"], join(september2005, "score.json"));
    const funds2008 = join(september2005, "funds-2008");
    unpack(join(september2005, "2008-funds.tar.gz"), funds2008);
    replay("september-2005-three-year", [forecast2005, market2005, funds2008, "--archived"],
      expected("september-2005-three-year-scorecard"));
    const formation2002 = join(september2002, "formation");
    const market2002 = join(september2002, "market");
    unpack(join(september2002, "formation-filings.tar.gz"), formation2002);
    unpack(join(september2002, "outcome-market.tar.gz"), market2002);
    const forecast2002 = join(september2002, "forecast.json");
    replay("september-2002-three-year", ["freeze", formation2002, join(crisis, "forecast.json")], forecast2002);
    replay("september-2002-three-year",
      ["score", forecast2002, september2002Study.forecastSha256, market2002, formation2005, "--archived"],
      expected("september-2002-three-year-scorecard"));
    const funds2007 = join(september2002, "funds-2007");
    const forecast2002Five = join(september2002, "five-year-forecast.json");
    unpack(join(september2002, "terminal-funds.tar.gz"), funds2007);
    for (const file of Object.keys(september2007Study.objects).filter(name => name.startsWith("2007-issuer-filings-"))) {
      unpack(join(september2007, file), september2007);
    }
    unpack(join(september2007, "2007-supplemental-reviews.tar.gz"), september2007);
    const forecast2007 = join(september2007, "forecast.json");
    replay("september-2007-three-year", ["freeze", september2007, funds2007, join(september2007, "roster.json")], forecast2007);
    replay("september-2007-three-year", ["score", forecast2007, market2005, september2007, "--archived"],
      expected("september-2007-three-year-scorecard"));
    replay("september-2007-fund-marks", [forecast2007, september2007, "--archived"], expected("september-2007-fund-marks-scorecard"));
    unpack(join(december2001, "2001-formation-documents.tar.gz"), december2001);
    unpack(join(december2001, "2001-issuer-filings.tar.gz"), december2001);
    replay("december-2001-seven-year", [december2001, join(december2001, "roster.json")], join(december2001, "forecast.json"));
    replay("bulk-wiki-coverage", ["--archived", join(bulkWiki, "wiki-extract.json")], expected("bulk-wiki-coverage-scorecard"));
    writeFileSync(forecast2002Five, runPython([join(root, "scripts", "valuation-research-september-2002-five-year.py"),
      "freeze", formation2002, join(crisis, "forecast.json")]));
    replay("september-2002-five-year", ["score", forecast2002Five, market2002, funds2007, "--archived"],
      expected("september-2002-five-year-scorecard"));
    const formation1998 = join(september1998, "formation");
    const market1998 = join(september1998, "market");
    unpack(join(september1998, "formation.tar.gz"), formation1998);
    unpack(join(september1998, "market.tar.gz"), market1998);
    assert.equal(createHash("sha256").update(readFileSync(expected("september-1998-seven-year-market"))).digest("hex"),
      september1998Score.marketRegistrationSha256);
    const forecast1998 = join(september1998, "forecast.json");
    replay("september-1998-seven-year", ["freeze", formation1998, join(formation1998, "ledger.json")], forecast1998);
    replay("september-1998-seven-year", ["score", market1998, forecast1998], join(september1998, "score.json"));
    const anchoredSevenYear = join(sevenYearLevelAnchor, "forecasts.json");
    replay("seven-year-level-anchor", ["freeze", forecast1998, join(crisis, "forecast.json"), join(older, "freeze.json")],
      anchoredSevenYear);
    replay("seven-year-level-anchor", ["score", anchoredSevenYear, join(september1998, "score.json"), join(crisis, "score.json"),
      join(older, "report.json"), join(older, "^GSPC.json")], join(sevenYearLevelAnchor, "score.json"));
    replay("september-2012", ["freeze", join(september2012, "prepared.json")], join(september2012, "forecasts.json"));
    for (const file of ["filings.tar.gz", "funds.tar.gz", "daily.tar.gz"]) {
      unpack(join(december2000Five, file), december2000Five);
    }
    const december2000Forecasts = join(december2000Five, "forecasts.json");
    replay("december-2000-five-year", ["freeze", december2000Five], december2000Forecasts);
    replay("december-2000-five-year", ["score", december2000Forecasts, december2000Five, join(older, "^GSPC.json"),
      join(december2000Five, "outcome.json")], join(december2000Five, "score.json"));
    const december2001Outcome = join(december1996Five, "outcome");
    unpack(join(december1996Five, "outcomes.tar.gz"), december2001Outcome);
    replay("december-1996-five-year", [join(december1996Five, "forecast.json"), december2001Outcome, "--archived"],
      expected("december-1996-five-year-scorecard"));
    replay("decision-ranges", comparisonArgs, expected("decision-ranges"));
    replay("market-cape", ["calendar", join(market, "shiller.xls"), "2026-11"], expected("market-cape-calendar"));
    const capeTransferReceipt = expected("market-cape-transfer-freeze");
    const { frozenAtUtc: capeTransferFrozenAt } = JSON.parse(readFileSync(capeTransferReceipt, "utf8")) as { frozenAtUtc: string };
    replay("market-cape-transfer", ["freeze", join(market, "shiller.xls"), capeTransferFrozenAt], capeTransferReceipt);
    replay("operating-model-comparison", comparisonArgs, expected("operating-model-comparison-scorecard"));
    replay("public-fair-value-formation", [expected("broad-january-2020-registration"), "freeze", join(january, "financials.json")],
      join(january, "forecast.json"));
    replay("public-fair-value-formation", [expected("broad-june-2021-registration"), "freeze", join(june, "financials.json")],
      join(june, "forecast.json"));
    replay("capital-weighted-calls", [capped, march, january], expected("capital-weighted-calls-scorecard"));
    const juneAudit = join(june, "class-audited-score.json");
    replay("june-2021-price-audit", [join(june, "forecast.json"), join(june, "market"), join(june, "score.json"),
      join(june, "class-evidence")], juneAudit);
    replay("capital-weighted-calls", [capped, march, january, "--additional-june", june, "--june-audit", juneAudit],
      join(june, "class-audited-capital-calls.json"));
    replay("market-cape-transfer", ["score", capped, march, january, june, juneAudit, forecast2005, join(september2005, "score.json")],
      expected("market-cape-transfer-scorecard"));
    const calendarRows = runPython([join(root, "scripts", "valuation-research-company-calendar-evidence.py"),
      capped, march, january, june, juneAudit, older, crisis, forecast2005, join(september2005, "score.json")]);
    const calendarScore = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      join(root, "scripts", "valuation-research-company-calendar-score.ts")], { cwd: root, input: calendarRows });
    if (process.argv.includes("--print-calendar-score")) {
      process.stdout.write(calendarScore);
      return;
    }
    assert.ok(calendarScore.equals(readFileSync(expected("company-calendar-score"))), "The company calendar score differs.");
    unpack(join(treasury, "treasury-reference.tar.gz"), treasury);
    replay("treasury-reference", [capped, march, january, june, juneAudit, older, crisis, treasury], join(treasury, "score.json"));
    replay("multiple-convergence", [capped, march], join(convergence, "report.json"));
    replay("multiple-convergence", [capped, march, "--summary"], expected("multiple-convergence-scorecard"));
    const driverScore = join(drivers, "score.json");
    replay("broad-value-drivers", [march, december, decemberPrices, drivers], driverScore);
    const durableForecast = join(durable, "forecast.json");
    replay("durable-earnings", ["freeze", march, december, drivers, durable], durableForecast);
    replay("durable-earnings", ["score", durableForecast, driverScore, march, decemberPrices], join(durable, "score.json"));
    const styleForecast = join(adaptive, "style-forecasts.json");
    replay("broad-adaptive-style", ["freeze", adaptive, join(adaptive, "raw")], styleForecast);
    replay("broad-adaptive-style", ["score", adaptive, styleForecast], join(adaptive, "style-score.json"));
    replay("corroborated-upside", [adaptive, styleForecast], expected("corroborated-upside-scorecard"));
    unpack(join(wealthSensitivity, "company-wealth-sensitivity.tar.gz"), wealthSensitivity);
    replay("company-wealth-sensitivity", [adaptive, styleForecast, january, march, june, wealthSensitivity],
      join(wealthSensitivity, "score.json"));
    replay("shortlist-ranking", [capped, march, january, june, juneAudit, adaptive, styleForecast],
      expected("shortlist-ranking-scorecard"));
    const earningsArgs = [january, march, june, join(adaptive, "raw")];
    const earningsForecast = join(earningsErrors, "earnings-forecasts.json");
    replay("broad-earnings-errors", ["freeze", ...earningsArgs], earningsForecast);
    replay("broad-earnings-errors", ["score", ...earningsArgs, earningsForecast, juneAudit],
      join(earningsErrors, "earnings-score.json"));
    replay("operating-hurdle", [join(earningsErrors, "earnings-score.json"), adaptive],
      join(earningsErrors, "operating-hurdle.json"));
    unpack(join(paired, "paired-horizons.tar.gz"), paired);
    replay("paired-horizons", [capped, join(paired, "marks"), join(paired, "charts"), join(paired, "operating-forecasts.json")],
      join(paired, "report.json"));
    unpack(join(forwardStyles, "forward-style-new-sources.tar.gz"), join(adaptive, "raw"));
    replay("forward-style", [join(december, "forecast.json"), join(december, "financials.json"),
      join(adaptive, "raw"), styleForecast], join(forwardStyles, "forward-styles.json"));
    const stressForecast = join(forwardStyles, "stress-forecasts.json");
    replay("shortlist-stress", ["freeze", adaptive, december, join(adaptive, "raw"), join(forwardStyles, "forward-styles.json")], stressForecast);
    replay("shortlist-stress", ["replay", stressForecast, adaptive], join(forwardStyles, "stress-score.json"));
    for (const cohort of [
      { folder: december2023, id: "december-2023", receipt: dec2023,
        styleFlags: ["--three-year"], earningsFlags: [] },
      { folder: june2022, id: "june-2022", receipt: jun2022,
        styleFlags: ["--standalone", expected("broad-june-2022-styles-registration")],
        earningsFlags: ["--registration", expected("company-earnings-2022-06-30-registration")] },
    ]) {
      const sources = join(cohort.folder, "company-facts");
      for (const file of Object.keys(cohort.receipt.objects).filter(name => name.startsWith("style-sources-"))) {
        unpack(join(cohort.folder, file), sources);
      }
      const forecast = join(cohort.folder, "forecast.json");
      const financials = join(cohort.folder, "financials.json");
      replay("public-fair-value-formation", [expected(`broad-${cohort.id}-registration`), "freeze", financials], forecast);
      replay("forward-style", [forecast, financials, sources, ...cohort.styleFlags], join(cohort.folder, "forward-styles.json"));
      replay("company-earnings", ["freeze-standalone", forecast, sources, ...cohort.earningsFlags],
        join(cohort.folder, "earnings-forecasts.json"));
    }
    const forwardDecisionReceipt = expected("forward-decision-receipt");
    const { registeredAtUtc: decisionRegisteredAt } =
      JSON.parse(readFileSync(forwardDecisionReceipt, "utf8")) as { registeredAtUtc: string };
    replay("forward-decision", [join(forwardStyles, "forward-styles.json"), decisionRegisteredAt], forwardDecisionReceipt);
    replay("valuation-family", [adaptive, styleForecast, join(forwardStyles, "forward-styles.json"),
      valuationFamily.frozenAtUtc], join(forwardStyles, "valuation-family.json"));
    replay("method-coverage", [adaptive, styleForecast], join(methodCoverage, "report.json"));
    replay("range-dispersion", [adaptive, styleForecast, join(forwardStyles, "forward-styles.json")],
      join(forwardStyles, "range-dispersion.json"));
    const reinvestmentForecast = join(reinvestment, "reinvestment-forecasts.json");
    const originalForecasts = [january, march, june, december].map(folder => join(folder, "forecast.json"));
    replay("reinvestment-forecast", ["freeze", ...originalForecasts, join(adaptive, "raw"), earningsForecast, durableForecast],
      reinvestmentForecast);
    replay("reinvestment-forecast", ["score", reinvestmentForecast, adaptive, styleForecast, join(earningsErrors, "earnings-score.json")],
      join(reinvestment, "reinvestment-score.json"));
    const accelerationFormations = join(acceleration, "formations");
    const accelerationDevelopment = join(acceleration, "development");
    for (const [name, formation, market, outcome, benchmark] of [
      ...["january-2020", "march-2020", "june-2021"].map(name => {
        const folder = join(adaptive, name);
        return [name, folder, folder, "outcome.json", "sp500.csv"];
      }),
      ["december-2021", december, decemberPrices, "score.json", "sp500.csv"],
      ["june-2022", june2022, acceleration, "june-2022-outcome.json", "june-2022-sp500.csv"],
      ["december-2023", december2023],
    ]) {
      const input = join(accelerationFormations, name);
      mkdirSync(input, { recursive: true });
      for (const file of ["forecast.json", "financials.json"]) copyFileSync(join(formation, file), join(input, file));
      if (market && outcome && benchmark) {
        const replay = join(accelerationDevelopment, name);
        mkdirSync(replay, { recursive: true });
        copyFileSync(join(market, outcome), join(replay, "outcome.json"));
        copyFileSync(join(market, benchmark), join(replay, "sp500.csv"));
      }
    }
    copyFileSync(join(earningsErrors, "earnings-score.json"), join(accelerationDevelopment, "earnings-score.json"));
    const accelerationForecasts = join(acceleration, "forecasts.json");
    replay("operating-acceleration", ["freeze", accelerationFormations], accelerationForecasts);
    replay("operating-acceleration", ["score", accelerationForecasts, accelerationDevelopment],
      join(acceleration, "development-score.json"));
    const enterpriseSources = join(enterprise, "facts");
    mkdirSync(enterpriseSources);
    const archivedFacts = join(adaptive, "raw");
    for (const [name, folder] of [["base", archivedFacts], ["december-2021", archivedFacts],
      ["june-2022", join(june2022, "company-facts")], ["december-2023", join(december2023, "company-facts")]]) {
      symlinkSync(folder, join(enterpriseSources, name), "dir");
    }
    const enterpriseForecasts = join(enterprise, "forecasts.json");
    replay("enterprise-multiple", ["freeze", accelerationFormations, enterpriseSources], enterpriseForecasts);
    replay("enterprise-multiple", ["score", enterpriseForecasts, accelerationDevelopment],
      join(enterprise, "development-score.json"));
    const annualEnterpriseForecasts = join(enterprise, "annual", "forecasts.json");
    replay("enterprise-multiple", ["freeze", accelerationFormations, enterpriseSources, "--annual-fallback"], annualEnterpriseForecasts);
    replay("enterprise-multiple", ["score", annualEnterpriseForecasts, accelerationDevelopment, "--annual-fallback"],
      join(enterprise, "annual", "development-score.json"));
    const horizonCapForecasts = join(horizonCap, "forecasts.json");
    replay("horizon-cap", ["freeze", accelerationFormations], horizonCapForecasts);
    replay("horizon-cap", ["score", horizonCapForecasts, accelerationDevelopment, capped, march, january, june,
      juneAudit, older, crisis], join(horizonCap, "development-score.json"));
    replay("horizon-cap", ["current-stress"], join(horizonCap, "current-stress.json"));
    unpack(join(ownMultiple, "prices.tar.gz"), ownMultiple);
    const ownMultipleForecasts = join(ownMultiple, "forecasts.json");
    replay("own-multiple", ["freeze", accelerationFormations, enterpriseSources, ownMultiple], ownMultipleForecasts);
    replay("own-multiple", ["score", ownMultipleForecasts, accelerationDevelopment], join(ownMultiple, "development-score.json"));
    replay("public-fair-value-formation", [formationCoverageRegistration, "audit-splits", join(june2022, "financials.json"),
      formationCoverage, accelerationFormations], expected("formation-coverage-audit"));
    unpack(join(recoveryBalance, "filings.tar.gz"), recoveryBalance);
    const recoveryBalanceForecasts = join(recoveryBalance, "forecasts.json");
    replay("recover-balance", ["freeze", accelerationFormations, recoveryBalance], recoveryBalanceForecasts);
    const breadth = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--experimental-strip-types", join(root, "scripts", "valuation-research-company-breadth.ts"), recoveryBalanceForecasts],
    { cwd: root });
    checkReplay("forward-company-breadth", breadth, expected("forward-company-breadth-receipt"));
    replay("recover-balance", ["score", recoveryBalanceForecasts, accelerationDevelopment],
      join(recoveryBalance, "development-score.json"));
    replay("recover-balance", ["forward-preflight", accelerationFormations, recoveryBalanceForecasts],
      expected("recover-balance-forward-preflight"));
    const trailingForecasts = join(trailingMultiple, "forecasts.json");
    replay("trailing-multiple", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts], trailingForecasts);
    replay("trailing-multiple", ["score", trailingForecasts, accelerationDevelopment],
      join(trailingMultiple, "development-score.json"));
    const gaapForecasts = join(gaapEarnings, "forecasts.json");
    replay("gaap-earnings", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts], gaapForecasts);
    replay("gaap-earnings", ["score", gaapForecasts, accelerationDevelopment], join(gaapEarnings, "development-score.json"));
    const trailingGrowthForecasts = join(trailingGrowth, "forecasts.json");
    replay("trailing-growth", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts],
      trailingGrowthForecasts);
    replay("trailing-growth", ["score", trailingGrowthForecasts, accelerationDevelopment],
      join(trailingGrowth, "development-score.json"));
    const growthScenariosForecast = join(growthScenarios, "forecasts.json");
    replay("growth-scenarios", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts],
      growthScenariosForecast);
    replay("growth-scenarios", ["score", growthScenariosForecast, accelerationDevelopment],
      join(growthScenarios, "development-score.json"));
    replay("company-error-attribution", [capped, march, january, june, juneAudit, older, crisis, forecast2005,
      join(september2005, "score.json"), join(december2000Five, "score.json"), growthScenariosForecast, accelerationDevelopment],
    join(companyErrorAttribution, "report.json"));
    const marginPersistenceForecast = join(marginPersistence, "forecasts.json");
    replay("margin-persistence", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts],
      marginPersistenceForecast);
    replay("margin-persistence", ["score", marginPersistenceForecast, accelerationDevelopment],
      join(marginPersistence, "development-score.json"));
    const operatingGrowthDurationForecast = join(operatingGrowthDuration, "forecasts.json");
    replay("operating-growth-duration", ["freeze", growthScenariosForecast, marginPersistenceForecast],
      operatingGrowthDurationForecast);
    replay("operating-growth-duration", ["score", operatingGrowthDurationForecast, accelerationDevelopment],
      expected("operating-growth-duration-scorecard"));
    const marginLevelForecast = join(marginLevel, "forecasts.json");
    replay("margin-level", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts], marginLevelForecast);
    replay("margin-level", ["score", marginLevelForecast, accelerationDevelopment], join(marginLevel, "development-score.json"));
    const incrementalMarginForecast = join(incrementalMargin, "forecasts.json");
    replay("incremental-margin", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts],
      incrementalMarginForecast);
    replay("incremental-margin", ["score", incrementalMarginForecast, accelerationDevelopment],
      join(incrementalMargin, "development-score.json"));
    const operatingLeverageForecast = join(operatingLeverage, "forecasts.json");
    replay("operating-leverage", ["freeze", accelerationFormations, growthScenariosForecast, incrementalMarginForecast],
      operatingLeverageForecast);
    replay("operating-leverage", ["score", operatingLeverageForecast, accelerationDevelopment], join(operatingLeverage, "score.json"));
    replay("challenger-error-attribution", [growthScenariosForecast, incrementalMarginForecast, accelerationDevelopment],
      join(challengerErrorAttribution, "report.json"));
    replay("company-industry-errors", ["freeze", accelerationFormations, recoveryBalanceForecasts],
      expected("company-industry-classifications"));
    replay("company-industry-errors", ["score", growthScenariosForecast, incrementalMarginForecast, accelerationDevelopment],
      join(companyIndustryErrors, "development-score.json"));
    const industryBlendForecast = join(industryBlend, "forecasts.json");
    replay("industry-blend", ["freeze", recoveryBalanceForecasts], industryBlendForecast);
    replay("industry-blend", ["score", industryBlendForecast, accelerationDevelopment], join(industryBlend, "development-score.json"));
    const companySweepPack = join(companySweep, "panels.json");
    replay("company-sweep-inputs", [capped, march, january, june, juneAudit, older, crisis, forecast2005,
      join(september2005, "score.json"), join(december2000Five, "score.json")], companySweepPack);
    replay("missed-winner-drivers", [join(earningsErrors, "earnings-score.json"), companySweepPack],
      expected("missed-winner-drivers-scorecard"));
    const modelSweepPack = join(modelSweep, "panels.json");
    const sweepSources = [recoveryBalance, growthScenarios, incrementalMargin, trailingMultiple, gaapEarnings, marginLevel,
      industryBlend, profitabilityPremium, marginPersistence, trailingGrowth].map(directory => join(directory, "forecasts.json"));
    replay("model-sweep-inputs", [accelerationDevelopment, "--forecasts", ...sweepSources], modelSweepPack);
    checkReplay("model-sweep", execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      join(root, "scripts", "valuation-research-model-sweep.ts"), "--pack", modelSweepPack], { cwd: root }), join(modelSweep, "summary.json"));
    replay("largest-company", [companySweepPack], join(largestCompanies, "score.json"));
    replay("era-calibration", [companySweepPack], expected("era-calibration-scorecard"));
    const eraCalibrationFreeze = JSON.parse(readFileSync(expected("era-calibration-freeze"), "utf8")) as { frozenAtUtc: string };
    replay("era-calibration", [companySweepPack, "--freeze", recoveryBalanceForecasts, "--as-of", eraCalibrationFreeze.frozenAtUtc],
      expected("era-calibration-forecasts"));
    replay("capital-upside-shortlist", [companySweepPack], join(capitalUpsideShortlist, "report.json"));
    replay("shortlist-lead-priority", [companySweepPack], expected("shortlist-lead-priority-scorecard"));
    replay("called-target-accuracy", [companySweepPack], expected("called-target-accuracy-scorecard"));
    replay("forecast-scaled-cap", [companySweepPack], expected("forecast-scaled-cap-scorecard"));
    replay("forward-earnings-yield", [earningsForecast, companySweepPack], expected("forward-earnings-yield-scorecard"));
    replay("company-assignment", [companySweepPack], expected("company-assignment-scorecard"));
    replay("size-rank-blend", [companySweepPack], expected("size-rank-blend-scorecard"));
    const issuerAccuracy = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--experimental-strip-types", join(root, "scripts", "valuation-research-development-issuer-accuracy.ts"), companySweepPack],
    { cwd: root });
    checkReplay("development-issuer-accuracy", issuerAccuracy, expected("development-issuer-accuracy-scorecard"));
    const sweep = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      join(root, "scripts", "valuation-research-company-sweep.ts"), "--pack", companySweepPack], { cwd: root });
    checkReplay("company-sweep", sweep, join(companySweep, "summary.json"));
    const threeYearSweep = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      join(root, "scripts", "valuation-research-three-year-cycle-sweep.ts"), "--modern", companySweepPack,
      "--recovery", forecast2002, "--downturn", forecast2005], { cwd: root });
    checkReplay("three-year-cycle-sweep", threeYearSweep, expected("three-year-cycle-sweep-scorecard"));
    const concordance = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      join(root, "scripts", "valuation-research-three-year-cycle-sweep.ts"), "--modern", companySweepPack,
      "--recovery", forecast2002, "--downturn", forecast2005, "--ranking"], { cwd: root });
    checkReplay("company-ranking-concordance", concordance, join(companySweep, "concordance.json"));
    const operatingShortlistForecast = join(operatingShortlist, "forecasts.json");
    replay("operating-shortlist", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts],
      operatingShortlistForecast);
    replay("operating-shortlist", ["score", operatingShortlistForecast, accelerationDevelopment], join(operatingShortlist, "score.json"));
    replay("shortlist-stress-triage", [operatingShortlistForecast, accelerationDevelopment], join(stressTriage, "score.json"));
    const profitabilityForecasts = join(profitabilityPremium, "forecasts.json");
    replay("profitability-premium", ["freeze", accelerationFormations, enterpriseSources, recoveryBalanceForecasts],
      profitabilityForecasts);
    replay("profitability-premium", ["score", profitabilityForecasts, accelerationDevelopment],
      join(profitabilityPremium, "development-score.json"));
    unpack(join(nvidiaFiling, "sec-filings.tar.gz"), nvidiaFiling);
    replay("nvidia-filing-audit", [nvidiaFiling], join(nvidiaFiling, "report.json"));
    unpack(join(trailingSales, "sec-sales.tar.gz"), trailingSales);
    replay("shortlist-trailing-sales", [trailingSales], join(trailingSales, "report.json"));
    replay("company-assumptions", [], expected("company-assumptions-2026-12-01"));
    const shortlist = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      join(root, "scripts", "valuation-research-company.ts"), "--snapshot", join(research, "company-decisions-2026-12-01.json"), "--shortlist"],
    { cwd: root });
    assert.ok(shortlist.equals(readFileSync(join(research, "company-shortlist-2026-12-01.md"))), "The dated shortlist replay differs.");
    const expanded = JSON.parse(readFileSync(join(research, "operating-company-extension-receipt.json"), "utf8")) as {
      snapshotSha256: string;
    };
    const snapshotBytes = readFileSync(join(research, "company-decisions-2026-12-01-expanded.json"));
    assert.equal(createHash("sha256").update(snapshotBytes).digest("hex"), expanded.snapshotSha256);
    const expandedShortlist = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      join(root, "scripts", "valuation-research-company.ts"), "--snapshot", join(research, "company-decisions-2026-12-01-expanded.json"),
      "--shortlist"], { cwd: root });
    assert.ok(expandedShortlist.equals(readFileSync(join(research, "company-shortlist-2026-12-01-expanded.md"))),
      "The expanded shortlist replay differs.");
    const coverage = JSON.parse(readFileSync(join(research, "operating-company-qualified-coverage-receipt.json"), "utf8")) as {
      snapshotSha256: string;
    };
    const coverageBytes = readFileSync(join(research, "company-decisions-2026-12-01-coverage-extension.json"));
    assert.equal(createHash("sha256").update(coverageBytes).digest("hex"), coverage.snapshotSha256);
    const coverageShortlist = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      join(root, "scripts", "valuation-research-company.ts"), "--shortlist"], { cwd: root });
    assert.ok(coverageShortlist.equals(readFileSync(join(research, "company-shortlist-2026-12-01-coverage-extension.md"))),
      "The default coverage extension shortlist replay differs.");
    if (roundoffByReplay.size) console.log(`Replay roundoff values by study: ${JSON.stringify(Object.fromEntries(roundoffByReplay))}`);
    console.log(`Verified ${verifiedReplays} valuation artifact replays from ${objects.length} private archive objects and three dated company snapshots.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (values["export-forecast-cache"]) await exportCache(values["export-forecast-cache"], []);
else await verify();
