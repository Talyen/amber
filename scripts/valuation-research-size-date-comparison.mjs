import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [archivePath, additionalDate] = process.argv.slice(2);
const cashDriverMode = "--compare-expanded-cash-drivers";
const cashComponentMode = "--compare-expanded-cash-components";
const cashConversionMode = "--compare-expanded-cash-conversion";
const trialActualsMode = "--export-expanded-trial-actuals";
const cashFilingCoverageMode = "--compare-cash-filing-coverage";
const fiveYearDriverMode = "--compare-five-year-cash-drivers";
const includeFilingCoverage = additionalDate === cashFilingCoverageMode;
const filingCalibration = includeFilingCoverage ? await import("./valuation-research-calibration.ts") : null;
const includeCashDrivers = [cashDriverMode, cashComponentMode, cashConversionMode, fiveYearDriverMode].includes(additionalDate);
const disjointModes = ["--compare-disjoint-windows", "--compare-expanded-disjoint-windows", cashDriverMode, cashComponentMode,
  cashConversionMode, trialActualsMode, cashFilingCoverageMode];
const fiveYearMode = "--compare-five-year-windows";
assert.ok(archivePath && (!additionalDate || ["--include-march-2021", fiveYearMode, fiveYearDriverMode, ...disjointModes].includes(additionalDate)),
  `Supply the private archive and optionally one of ${["--include-march-2021", ...disjointModes, fiveYearMode, fiveYearDriverMode].join(", ")}.`);
const archive = resolve(archivePath);
const metadata = "research/valuation";
const models = ["incumbent", "persistence", "normalized"];
const issuerExport = includeFilingCoverage ? "--cash-filing-coverage" : additionalDate === trialActualsMode ? "--trial-actuals" :
  additionalDate === cashConversionMode ? "--cash-conversion" : additionalDate === cashComponentMode ? "--cash-components" :
  includeCashDrivers ? "--cash-drivers" : "--issuer-errors";
const horizons = { oneYear: 1, threeYears: 3 };
const sizes = { large: "SPY", mid: "MDY", small: "IJR" };
const engineFiles = [
  ...Object.values(sizes).map((fund) => join("operating-size-horizons-2020q3", fund + "-freeze", "engine.json.gz")),
  join("fundamentals-spy-2023q3", "retro-freeze", "engine.json.gz"),
  join("fundamentals-mdy-2023q3", "expanded-price-bridge", "retrospective-freeze", "engine.json.gz"),
  join("fundamentals-ijr-2023q3", "retrospective-freeze", "engine.json.gz"),
];

function read(path) {
  const raw = readFileSync(path);
  return { data: JSON.parse(raw), sha256: createHash("sha256").update(raw).digest("hex") };
}

const conversionRegistration = additionalDate === cashConversionMode ?
  read(join(metadata, "operating-cash-conversion-registration.json")) : null;
if (conversionRegistration) {
  assert.equal(conversionRegistration.data.schemaVersion, 1);
  assert.ok(Date.parse(conversionRegistration.data.registeredAt) <= Date.now());
  for (const [name, digest] of Object.entries(conversionRegistration.data.sourceSha256)) {
    assert.equal(read(join(metadata, name)).sha256, digest);
  }
}

function offline(script, ...args) {
  return execFileSync(process.execPath,
    ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", join("scripts", script), ...args],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
}

function scoresForRegisteredFunds(workspace, quarter, reference, fiveYearRegistration) {
  const study = join(archive, "operating-size-horizons-" + quarter);
  return Object.fromEntries(Object.entries(sizes).filter(([, fund]) => Object.hasOwn(reference.cohortScores, fund)).map(([size, fund]) => {
    const output = join(workspace, quarter + "-" + fund);
    offline("valuation-research-largecap-2023-outcomes.ts", join(study, fund + "-freeze"), output,
      join(study, fund + "-outcomes"), join(metadata, "operating-size-horizons-" + quarter + "-registration.json"),
      ...(fiveYearRegistration ? [includeCashDrivers ? "--five-year-cash-drivers" : "--five-year-extension", fiveYearRegistration] : [issuerExport]));
    assert.equal(read(join(output, "score.json")).sha256, reference.cohortScores[fund].scoreSha256);
    const rows = read(join(output, "issuer-errors.json")).data;
    assert.equal(rows.oneYear.length, reference.cohortScores[fund].commonCashIssuers);
    return [size, rows];
  }));
}

function scores2023(workspace, largeReference, adjustedReference, expandedReference) {
  const study = join(archive, "fundamentals-spy-2023q3");
  const output = join(workspace, "2023-SPY");
  offline("valuation-research-largecap-2023-outcomes.ts", join(study, "retro-freeze"), output, join(study, "outcomes"),
    join(metadata, "largecap-operating-2023q3-registration.json"), issuerExport);
  assert.equal(read(join(output, "score.json")).sha256, largeReference.offlineReplayScoreSha256);
  const large = read(join(output, "issuer-errors.json")).data;
  assert.equal(large.oneYear.length, largeReference.countBothHorizons);
  if (expandedReference) {
    return { large, ...scoresForRegisteredFunds(workspace, "2023q3-expanded", expandedReference) };
  }
  const { midCap, smallCap, ...rest } = JSON.parse(offline("valuation-research-operating-size-horizons.ts",
    "capitalization-issuer-errors", archive, join(archive, "operating-size-horizons-2023q3-verified")));
  const { issuerErrors: mid, ...midSummary } = midCap;
  const { issuerErrors: small, ...smallSummary } = smallCap;
  assert.deepEqual({ ...rest, midCap: midSummary, smallCap: smallSummary }, adjustedReference);
  assert.equal(mid.oneYear.length, adjustedReference.midCap.oneYear.issuers);
  assert.equal(small.oneYear.length, adjustedReference.smallCap.oneYear.issuers);
  return { large, mid, small };
}

function validate(rowsBySize, includeFiveYears = false) {
  const issuers = new Map();
  for (const size of Object.keys(sizes)) {
    const { oneYear, threeYears, fiveYears } = rowsBySize[size];
    assert.ok(oneYear.length > 1);
    const keys = (rows) => rows.map(({ issuerId }) => issuerId).sort();
    assert.deepEqual(keys(oneYear), keys(threeYears));
    if (includeFiveYears) assert.deepEqual(keys(oneYear), keys(fiveYears));
    for (const row of [...oneYear, ...threeYears, ...(includeFiveYears ? fiveYears : [])]) {
      assert.match(row.issuerId, /^\d{10}$/);
      assert.ok(models.every((name) => Number.isFinite(row[name]) && row[name] >= 0), row.issuerId);
    }
    for (const { issuerId } of oneYear) {
      assert.ok(!issuers.has(issuerId), "An issuer can occur once per date.");
      issuers.set(issuerId, size);
    }
  }
  return issuers;
}

function compareFiveYearWindows(workspace) {
  const cohorts = ["2020q2", "2021q1"].map((quarter) => {
    const prefix = join(metadata, `operating-size-horizons-${quarter}`);
    const extensionPath = prefix + "-five-year-registration.json";
    const registration = read(prefix + "-registration.json");
    const extension = read(extensionPath);
    const score = read(prefix + "-five-year-score.json");
    assert.equal(score.data.registrationSha256, registration.sha256);
    assert.equal(score.data.extensionSha256, extension.sha256);
    assert.deepEqual(score.data.formation, registration.data.formationCutoff);
    const rows = scoresForRegisteredFunds(workspace, quarter, score.data, extensionPath);
    return { score, registration, extension, rows, issuers: validate(rows, true), date: score.data.formation.date,
      outcomeAvailableThrough: extension.data.fifthYearAvailabilityThrough };
  });
  const [first, later] = cohorts;
  assert.equal(later.extension.data.earlierFiveYearScoreSha256, first.score.sha256);
  assert.equal(first.score.data.engineSha256, later.score.data.engineSha256);
  assert.ok(first.date < later.date && later.date < first.outcomeAvailableThrough && first.outcomeAvailableThrough < later.outcomeAvailableThrough);
  const minimumIssuers = first.extension.data.minimumMatchedIssuersPerCapitalizationBand;
  assert.equal(later.extension.data.minimumMatchedIssuersPerCapitalizationBand, minimumIssuers);
  const sizeBandsUsdMillions = Object.fromEntries(Object.entries(sizes).map(([size, fund]) => {
    const range = first.registration.data.funds[fund].formationRegistration.marketCapRangeUsdMillions;
    assert.deepEqual(later.registration.data.funds[fund].formationRegistration.marketCapRangeUsdMillions, range);
    return [size, range];
  }));
  const repeatedIssuers = [...first.issuers.keys()].filter((issuer) => later.issuers.has(issuer));
  const report = Object.keys(sizes).map((size) => ({ size, ...describeDates(cohorts.map(({ date, outcomeAvailableThrough, rows }) =>
    ({ date, outcomeAvailableThrough, rows: rows[size].fiveYears })), minimumIssuers) }));
  const comparison = { schemaVersion: 1, mode: "historical-development-cash-error-comparison", horizonYears: 5,
    measure: "mean-absolute-error-pct-of-formation-revenue-per-share", overlappingFilingWindows: true,
    dates: cohorts.map(({ date }) => date), sizeBandsUsdMillions, minimumIssuers, engineSha256: first.score.data.engineSha256,
    sourceSha256: { june2020: first.score.sha256, march2021: later.score.sha256 },
    distinctIssuers: new Set([...first.issuers.keys(), ...later.issuers.keys()]).size,
    issuersMeasuredAtBothDates: repeatedIssuers.length,
    issuersMeasuredInDifferentBandsAcrossDates: repeatedIssuers.filter((issuer) => first.issuers.get(issuer) !== later.issuers.get(issuer)).length,
    report };
  if (!includeCashDrivers) return comparison;

  const reference = read(join(metadata, "operating-size-five-year-date-comparison.json"));
  assert.deepEqual(comparison, reference.data);
  const repeats = new Set(repeatedIssuers);
  return { schemaVersion: 1, mode: "historical-cash-error-hindsight-diagnostic", measure: comparison.measure,
    sourceComparisonSha256: reference.sha256, dates: comparison.dates, overlappingFilingWindows: true,
    sizeBandsUsdMillions, minimumIssuers, distinctIssuers: comparison.distinctIssuers,
    issuersMeasuredAtBothDates: comparison.issuersMeasuredAtBothDates,
    groups: cohorts.flatMap(({ date, rows }) => Object.entries({ ...horizons, fiveYears: 5 }).map(([key, years]) => {
      const group = cashDriverGroup(rows, key, date, years);
      const pooled = Object.values(rows).flatMap((cohort) => cohort[key]);
      const repeated = pooled.filter(({ issuerId }) => repeats.has(issuerId));
      assert.equal(repeated.length, repeats.size);
      return { ...group, forecastMeanAbsoluteErrors: means(pooled), repeatedIssuers: describeCashDrivers(repeated) };
    })) };
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const means = (rows) => Object.fromEntries(models.map((name) => [name, mean(rows.map((row) => row[name]))]));
const equalWeight = (first, last) => Object.fromEntries(models.map((name) => [name, (first[name] + last[name]) / 2]));

function describeCashDrivers(rows) {
  const drivers = ["actualRevenue", "actualNetCashMargin", "actualDilutedShares"];
  assert.ok(rows.length && rows.every(({ drivers: errors }) => drivers.every((driver) => Number.isFinite(errors?.[driver]) && errors[driver] >= 0)));
  const meanAbsoluteError = mean(rows.map(({ incumbent }) => incumbent));
  const substitutions = Object.fromEntries(drivers.map((driver) => {
    const absoluteErrors = rows.map(({ drivers: errors }) => errors[driver]);
    const substitutedError = mean(absoluteErrors);
    return [driver, { meanAbsoluteError: substitutedError, improvement: meanAbsoluteError - substitutedError,
      improvedIssuers: rows.filter(({ incumbent }, index) => absoluteErrors[index] < incumbent).length }];
  }));
  return { issuers: rows.length, meanAbsoluteError, substitutions };
}

function cashDriverGroup(sample, key, date, years) {
  return { date, years,
    pooled: describeCashDrivers(Object.values(sample).flatMap((cohort) => cohort[key])),
    bySize: Object.fromEntries(Object.keys(sizes).map((size) => [size, describeCashDrivers(sample[size][key])])),
  };
}

function describeCashComponents(rows) {
  const components = ["operatingCashFlow", "capitalExpenditure", "stockCompensation"];
  const observations = rows.map(({ drivers }) => drivers.cashComponents);
  assert.ok(observations.length && observations.every((row) => row && Number.isFinite(row.forecastError) &&
    Number.isFinite(row.forecastChange) && components.every((key) => Number.isFinite(row.marginChanges[key]))));
  const summarize = (values) => ({ signed: mean(values), absolute: mean(values.map(Math.abs)) });
  return { issuers: observations.length,
    meanForecastError: summarize(observations.map(({ forecastError }) => forecastError)),
    meanForecastChange: summarize(observations.map(({ forecastChange }) => forecastChange)),
    meanRealizedChange: summarize(observations.map(({ marginChanges }) => components.reduce((sum, key) => sum + marginChanges[key], 0))),
    components: Object.fromEntries(components.map((key) => [key, {
      meanRealizedChange: summarize(observations.map(({ marginChanges }) => marginChanges[key])),
      largestAbsoluteChangeIssuers: observations.filter(({ marginChanges }) =>
        components.every((other) => other === key || Math.abs(marginChanges[key]) > Math.abs(marginChanges[other]))).length,
    }])) };
}

function describeCashConversion(rows, minimumIssuers) {
  const observations = rows.map(({ drivers }) => drivers.cashConversion);
  const statuses = Object.fromEntries([...Map.groupBy(observations, ({ status }) => status)]
    .sort(([left], [right]) => left.localeCompare(right)).map(([status, group]) => [status, group.length]));
  const matched = observations.filter(({ status }) => status === "matched");
  const amounts = ["operatingIncome", "cashConversionResidual", "operatingCashMarginChange"];
  assert.ok(matched.every((row) => amounts.every((name) => Number.isFinite(row[name])) &&
    Math.abs(row.operatingIncome + row.cashConversionResidual - row.operatingCashMarginChange) < 1e-10));
  return { matchedCashIssuers: rows.length, matchedConversionIssuers: matched.length,
    meetsDescriptiveCoverageFloor: matched.length >= minimumIssuers, statuses,
    explicitWorkingCapitalFacts: {
      atFormation: observations.filter(({ formationWorkingCapitalTagged }) => formationWorkingCapitalTagged).length,
      atOutcome: observations.filter(({ outcomeWorkingCapitalTagged }) => outcomeWorkingCapitalTagged).length,
      atBoth: observations.filter(({ formationWorkingCapitalTagged, outcomeWorkingCapitalTagged }) =>
        formationWorkingCapitalTagged && outcomeWorkingCapitalTagged).length,
    },
    changeByComponent: Object.fromEntries(amounts.map((name) => {
      const values = matched.map((row) => row[name]);
      return [name, values.length ? { signed: mean(values), absolute: mean(values.map(Math.abs)) } : null];
    })),
    largerAbsoluteMovement: {
      operatingIncome: matched.filter((row) => Math.abs(row.operatingIncome) > Math.abs(row.cashConversionResidual)).length,
      cashConversionResidual: matched.filter((row) => Math.abs(row.cashConversionResidual) > Math.abs(row.operatingIncome)).length,
    } };
}

function cashConversionReport(samples, prior, minIssuers) {
  const registration = conversionRegistration;
  assert.ok(registration);
  assert.deepEqual(registration.data.windows.dates, prior.data.dates);
  assert.deepEqual(registration.data.windows.horizons, Object.values(horizons));
  assert.deepEqual(registration.data.windows.sizeBands, Object.keys(sizes));
  const groups = [];
  for (const [key, years] of Object.entries(horizons)) {
    const pooled = samples.map((sample) => Object.values(sample).flatMap((rows) => rows[key]));
    const both = pooled.map((rows) => new Set(rows.filter(({ drivers }) => drivers.cashConversion.status === "matched")
      .map(({ issuerId }) => issuerId)));
    const repeated = new Set([...both[0]].filter((issuer) => both[1].has(issuer)));
    for (const [index, sample] of samples.entries()) {
      groups.push({ date: prior.data.dates[index], years, pooled: describeCashConversion(pooled[index], minIssuers),
        bySize: Object.fromEntries(Object.keys(sizes).map((size) => [size, describeCashConversion(sample[size][key], minIssuers)])),
        sameIssuersAtBothDates: describeCashConversion(pooled[index].filter(({ issuerId }) => repeated.has(issuerId)), minIssuers) });
    }
  }
  return { schemaVersion: 1, mode: "historical-cash-conversion-diagnostic", measure: "percentage-points-of-revenue",
    registrationSha256: registration.sha256, sourceCashComponentsSha256: prior.sha256,
    minimumDescriptiveIssuersPerSize: minIssuers, groups };
}

function describe(mae) {
  const [best, next] = models.toSorted((a, b) => mae[a] - mae[b]);
  return { mae, lowestMae: best, advantageOverNextLowest: mae[next] - mae[best],
    incumbentMinusPersistence: mae.incumbent - mae.persistence, incumbentMinusNormalized: mae.incumbent - mae.normalized };
}

function repeated(first, last) {
  const right = new Map(last.map((row) => [row.issuerId, row]));
  const left = first.filter(({ issuerId }) => right.has(issuerId));
  if (left.length < 2) return { distinctIssuers: left.length, byDate: null, equalDateWeight: null };
  const followUp = left.map(({ issuerId }) => right.get(issuerId));
  const firstMeans = means(left);
  const lastMeans = means(followUp);
  const averageErrors = left.map((row, index) => equalWeight(row, followUp[index]));
  const omitted = averageErrors.map((_, index) =>
    describe(means(averageErrors.filter((_, offset) => index !== offset))));
  const range = (field) => ({ low: Math.min(...omitted.map((row) => row[field])),
    high: Math.max(...omitted.map((row) => row[field])) });
  return { distinctIssuers: left.length, byDate: [describe(firstMeans), describe(lastMeans)],
    equalDateWeight: describe(equalWeight(firstMeans, lastMeans)),
    leaveOneIssuerOut: { incumbentMinusPersistence: range("incumbentMinusPersistence"),
      incumbentMinusNormalized: range("incumbentMinusNormalized") } };
}

function describeDates(cohorts, minimumIssuers) {
  const average = (rows) => describe(means(rows.map(({ rows: issuers }) => means(issuers))));
  const disjoint = [];
  for (const cohort of cohorts.toSorted((a, b) => a.outcomeAvailableThrough.localeCompare(b.outcomeAvailableThrough))) {
    if (!disjoint.length || cohort.date > disjoint.at(-1).outcomeAvailableThrough) disjoint.push(cohort);
  }
  const issuerMaps = cohorts.map(({ rows }) => new Map(rows.map(({ issuerId, ...errors }) => [issuerId, errors])));
  const commonIssuers = [...issuerMaps[0].keys()].filter((id) => issuerMaps.every((issuers) => issuers.has(id)));
  const commonCohorts = cohorts.map((cohort, index) => ({ ...cohort, rows: commonIssuers.map((id) => issuerMaps[index].get(id)) }));
  const omissions = cohorts.map(({ date }, index) => ({ omittedDate: date,
    ...average(cohorts.filter((_, other) => other !== index)) }));
  const byDate = ({ date, rows }) => ({ date, issuers: rows.length, ...describe(means(rows)) });
  const covered = cohorts.filter(({ rows }) => rows.length >= minimumIssuers);
  return {
    byDate: cohorts.map((cohort) => ({ ...byDate(cohort), outcomeAvailableThrough: cohort.outcomeAvailableThrough,
      meetsDescriptiveCoverageFloor: cohort.rows.length >= minimumIssuers })),
    equalDateWeight: average(cohorts),
    equalDateWeightAboveCoverageFloor: covered.length ? { dates: covered.map(({ date }) => date), ...average(covered) } : null,
    leaveOneDateOut: omissions,
    disjointWindowSensitivity: { dates: disjoint.map(({ date }) => date), ...average(disjoint) },
    repeatedIssuers: { distinctIssuers: commonIssuers.length,
      byDate: commonIssuers.length >= 2 ? commonCohorts.map(byDate) : null,
      equalDateWeight: commonIssuers.length >= 2 ? average(commonCohorts) : null },
  };
}

function describeFilingCoverage(rows, matchedAtBothHorizons) {
  assert.equal(new Set(rows.map(({ issuerId }) => issuerId)).size, rows.length);
  const scored = rows.filter(({ actual }) => actual !== null);
  const comparable = rows.filter(({ scopeBreak }) => !scopeBreak);
  assert.ok(scored.every(({ scopeBreak }) => !scopeBreak));
  const unresolved = comparable.filter(({ actual }) => actual === null);
  const withheldReasons = Object.fromEntries([...Map.groupBy(unresolved, ({ withholding }) => withholding)]
    .map(([reason, entries]) => [reason, entries.length]));
  const observedMae = means(scored.map((row) =>
    Object.fromEntries(models.map((model) => [model, Math.abs(row[model] - row.actual)]))));
  const comparison = (first, second) => filingCalibration.pairedAbsoluteErrorBounds(comparable.map((row) =>
    ({ first: row[first], second: row[second], actual: row.actual })));
  const comparisons = Object.fromEntries(models.flatMap((first, index) => models.slice(index + 1).map((second) =>
    [`${first}-minus-${second}`, comparison(first, second)])));
  const robustWinner = models.find((model) => models.every((reference) => reference === model ||
    comparison(model, reference).fullSampleMaeDifferenceBoundsPctPoints?.upper < 0)) ?? null;
  return { forecasts: rows.length, documentedScopeBreaks: rows.length - comparable.length,
    observed: scored.length, matchedAtBothHorizons, unresolved: unresolved.length, withheldReasons,
    observedMae, comparisons, robustWinner };
}

function compareDisjoint(workspace, engineSha256, sizeBandsUsdMillions, later, laterRegistration, laterSources) {
  const earlierQuarter = "2020q2";
  const earlierName = "operating-size-horizons-" + earlierQuarter;
  const earlierScore = read(join(metadata, earlierName + "-score.json"));
  const earlierRegistration = read(join(metadata, earlierName + "-registration.json"));
  const minimumIssuers = earlierRegistration.data.minimumMatchedIssuersPerCapitalizationBand;
  const earlierDate = earlierRegistration.data.formationCutoff.date;
  const laterDate = laterRegistration.data.formationCutoff.date;
  assert.equal(earlierRegistration.sha256, earlierScore.data.registrationSha256);
  assert.equal(earlierDate, earlierScore.data.formation.date);
  assert.equal(earlierScore.data.engineSha256, engineSha256);
  assert.ok(Number.isSafeInteger(minimumIssuers) && minimumIssuers > 0);
  for (const [size, fund] of Object.entries(sizes)) {
    assert.deepEqual(earlierRegistration.data.funds[fund].formationRegistration.marketCapRangeUsdMillions, sizeBandsUsdMillions[size]);
    const file = join(archive, earlierName, fund + "-freeze", "engine.json.gz");
    assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), engineSha256);
  }
  const earlier = scoresForRegisteredFunds(workspace, earlierQuarter, earlierScore.data);
  const earlierIssuers = validate(earlier);
  const laterIssuers = validate(later);
  const report = Object.keys(sizes).map((size) => ({ size, horizons: Object.entries(horizons).map(([key, years]) => {
    const cutoff = years === 1 ? "firstYearAvailabilityThrough" : "thirdYearAvailabilityThrough";
    const firstThrough = earlierRegistration.data[cutoff];
    const lastThrough = laterRegistration.data[cutoff];
    assert.ok(earlierDate < firstThrough && firstThrough < laterDate && laterDate < lastThrough);
    const periodResults = describeDates([
      { date: earlierDate, outcomeAvailableThrough: firstThrough, rows: earlier[size][key] },
      { date: laterDate, outcomeAvailableThrough: lastThrough, rows: later[size][key] },
    ], minimumIssuers);
    return { years, ...periodResults,
      disjointWindowsAboveCoverageFloor: periodResults.byDate.filter(({ meetsDescriptiveCoverageFloor }) => meetsDescriptiveCoverageFloor).length };
  }) }));
  const comparison = { schemaVersion: 1, mode: "historical-development-cash-error-comparison",
    measure: "mean-absolute-error-pct-of-formation-revenue-per-share", dates: [earlierDate, laterDate], sizeBandsUsdMillions, minimumIssuers,
    engineSha256, sourceSha256: { june2020: earlierScore.sha256, ...laterSources },
    distinctIssuers: new Set([...earlierIssuers.keys(), ...laterIssuers.keys()]).size,
    issuersMeasuredAtBothDates: [...earlierIssuers.keys()].filter((issuer) => laterIssuers.has(issuer)).length,
    report };
  if (!includeCashDrivers && !includeFilingCoverage && additionalDate !== trialActualsMode) return comparison;

  const reference = read(join(metadata, "operating-size-expanded-disjoint-date-comparison.json"));
  assert.deepEqual(comparison, reference.data);
  if (additionalDate === trialActualsMode) return { comparisonSha256: reference.sha256,
    cohorts: [{ date: earlierDate, rows: earlier }, { date: laterDate, rows: later }] };
  if (includeFilingCoverage) return { schemaVersion: 1, comparisonSha256: reference.sha256,
    scope: "Historical development. Pairwise error bounds keep frozen forecasts whose comparable outcomes are unresolved and exclude documented scope breaks.",
    measure: comparison.measure, groups: [earlier, later].flatMap((sample, index) => Object.entries(horizons).map(([key, years]) => ({
      date: comparison.dates[index], years,
      pooled: describeFilingCoverage(Object.values(sample).flatMap(({ filingCoverage }) => filingCoverage[key]),
        Object.values(sample).reduce((sum, cohort) => sum + cohort[key].length, 0)),
      bySize: Object.fromEntries(Object.keys(sizes).map((size) => [size,
        describeFilingCoverage(sample[size].filingCoverage[key], sample[size][key].length)])),
    }))) };
  const driverReport = { schemaVersion: 1, mode: "historical-cash-error-hindsight-diagnostic", measure: comparison.measure,
    sourceComparisonSha256: reference.sha256, dates: comparison.dates, sizeBandsUsdMillions, minimumIssuers,
    distinctIssuers: comparison.distinctIssuers, issuersMeasuredAtBothDates: comparison.issuersMeasuredAtBothDates,
    groups: [earlier, later].flatMap((sample, index) => Object.entries(horizons)
      .map(([key, years]) => cashDriverGroup(sample, key, comparison.dates[index], years))) };
  if (additionalDate !== cashComponentMode && additionalDate !== cashConversionMode) return driverReport;

  const driverReference = read(join(metadata, "operating-size-expanded-cash-drivers.json"));
  assert.deepEqual(driverReport, driverReference.data);
  const componentReport = { schemaVersion: 1, mode: "historical-cash-margin-component-diagnostic",
    measure: "percentage-points-of-revenue", sourceCashDriverDiagnosticSha256: driverReference.sha256,
    dates: comparison.dates, sizeBandsUsdMillions, distinctIssuers: comparison.distinctIssuers,
    issuersMeasuredAtBothDates: comparison.issuersMeasuredAtBothDates,
    groups: [earlier, later].flatMap((sample, index) => Object.entries(horizons).map(([key, years]) => ({
      date: comparison.dates[index], years,
      pooled: describeCashComponents(Object.values(sample).flatMap((cohort) => cohort[key])),
      bySize: Object.fromEntries(Object.keys(sizes).map((size) => [size, describeCashComponents(sample[size][key])])),
    }))) };
  if (additionalDate !== cashConversionMode) return componentReport;
  const componentReference = read(join(metadata, "operating-size-expanded-cash-components.json"));
  assert.deepEqual(componentReport, componentReference.data);
  return cashConversionReport([earlier, later], componentReference, minimumIssuers);
}

if ([fiveYearMode, fiveYearDriverMode].includes(additionalDate)) {
  const workspace = mkdtempSync(join(tmpdir(), "amber-five-year-date-comparison-"));
  try {
    console.log(JSON.stringify(compareFiveYearWindows(workspace), null, 2));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  process.exit(0);
}

const reference20 = read(join(metadata, "operating-size-horizons-2020q3-score.json"));
const reference23Large = read(join(metadata, "largecap-operating-2023q3-score.json"));
const reference23Adjusted = read(join(metadata, "operating-size-horizons-2023q3-capitalization-sensitivity.json"));
const registration20 = read(join(metadata, "operating-size-horizons-2020q3-registration.json"));
const registration23 = read(join(metadata, "largecap-operating-2023q3-registration.json"));
assert.equal(registration20.sha256, reference20.data.registrationSha256);
assert.equal(registration20.sha256, reference23Adjusted.data.capitalizationRegistrationSha256);
const sizeBandsUsdMillions = Object.fromEntries(Object.entries(sizes).map(([size, fund]) =>
  [size, registration20.data.funds[fund].formationRegistration.marketCapRangeUsdMillions]));
assert.equal(registration23.data.largeCapitalizationUsdMillions, sizeBandsUsdMillions.large.minimumInclusive);
assert.deepEqual(reference23Adjusted.data.midCap.rangeUsdMillions, sizeBandsUsdMillions.mid);
assert.deepEqual(reference23Adjusted.data.smallCap.rangeUsdMillions, sizeBandsUsdMillions.small);
for (const file of engineFiles) {
  assert.equal(createHash("sha256").update(readFileSync(join(archive, file))).digest("hex"), reference20.data.engineSha256);
}
const workspace = mkdtempSync(join(tmpdir(), "amber-size-date-comparison-"));
try {
  const expanded = additionalDate === "--compare-expanded-disjoint-windows" || additionalDate === trialActualsMode || includeCashDrivers || includeFilingCoverage ?
    readExpandedRegistration() : null;
  const last = scores2023(workspace, reference23Large.data, reference23Adjusted.data, expanded?.data);
  if (disjointModes.includes(additionalDate)) {
    const sizeRegistration = read(join(metadata, "operating-size-horizons-2023q3-registration.json"));
    assert.equal(sizeRegistration.sha256, reference23Adjusted.data.comparisonStudySha256);
    for (const cutoff of ["firstYearAvailabilityThrough", "thirdYearAvailabilityThrough"]) {
      assert.equal(sizeRegistration.data[cutoff], registration23.data[cutoff]);
    }
    assert.equal(registration23.data.formationCutoff.date, reference23Adjusted.data.decisionDate);
    const report = compareDisjoint(workspace, reference20.data.engineSha256, sizeBandsUsdMillions, last, registration23, {
      september2023Large: reference23Large.sha256,
      ...(expanded ? { september2023ExpandedMidAndSmall: expanded.sha256 }
        : { september2023MidAndSmallSameCapitalizationRanges: reference23Adjusted.sha256 }),
    });
    console.log(JSON.stringify(report, null, 2));
  } else {
    runOverlappingComparison(workspace, last);
  }
} finally {
  rmSync(workspace, { recursive: true, force: true });
}

function readExpandedRegistration() {
  const name = "operating-size-horizons-2023q3-expanded";
  const registration = read(join(metadata, name + "-registration.json"));
  const score = read(join(metadata, name + "-score.json"));
  assert.deepEqual(Object.keys(registration.data.funds).sort(), ["IJR", "MDY"]);
  assert.deepEqual(Object.keys(score.data.cohortScores).sort(), ["IJR", "MDY"]);
  assert.equal(score.data.registrationSha256, registration.sha256);
  assert.equal(score.data.engineSha256, reference20.data.engineSha256);
  assert.equal(score.data.formation.date, registration23.data.formationCutoff.date);
  assert.equal(registration.data.formationCutoff.date, registration23.data.formationCutoff.date);
  for (const cutoff of ["firstYearAvailabilityThrough", "thirdYearAvailabilityThrough"]) {
    assert.equal(registration.data[cutoff], registration23.data[cutoff]);
  }
  for (const size of ["mid", "small"]) {
    const fund = sizes[size];
    assert.deepEqual(registration.data.funds[fund].formationRegistration.marketCapRangeUsdMillions, sizeBandsUsdMillions[size]);
    const file = join(archive, name, fund + "-freeze", "engine.json.gz");
    assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), reference20.data.engineSha256);
  }
  return score;
}

function runOverlappingComparison(workspace, last) {
  const first = scoresForRegisteredFunds(workspace, "2020q3", reference20.data);
  const firstIssuers = validate(first);
  const lastIssuers = validate(last);
  if (additionalDate) {
    const reference21 = read(join(metadata, "operating-size-horizons-2021q1-score.json"));
    const registration21 = read(join(metadata, "operating-size-horizons-2021q1-registration.json"));
    assert.equal(registration21.sha256, reference21.data.registrationSha256);
    assert.equal(reference21.data.engineSha256, reference20.data.engineSha256);
    assert.deepEqual(Object.fromEntries(Object.entries(sizes).map(([size, fund]) =>
      [size, registration21.data.funds[fund].formationRegistration.marketCapRangeUsdMillions])), sizeBandsUsdMillions);
    for (const fund of Object.values(sizes)) {
      const file = join(archive, "operating-size-horizons-2021q1", fund + "-freeze", "engine.json.gz");
      assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), reference20.data.engineSha256);
    }
    const registration23Sizes = read(join(metadata, "operating-size-horizons-2023q3-registration.json"));
    assert.equal(registration23Sizes.sha256, reference23Adjusted.data.comparisonStudySha256);
    for (const key of ["firstYearAvailabilityThrough", "thirdYearAvailabilityThrough"]) {
      assert.equal(registration23Sizes.data[key], registration23.data[key]);
    }
    const intermediate = scoresForRegisteredFunds(workspace, "2021q1", reference21.data);
    const intermediateIssuers = validate(intermediate);
    const minimumIssuers = registration21.data.minimumMatchedIssuersPerCapitalizationBand;
    assert.ok(Number.isSafeInteger(minimumIssuers) && minimumIssuers > 0);
    const dates = [reference20.data.formation.date, reference21.data.formation.date, reference23Adjusted.data.decisionDate];
    const samples = [first, intermediate, last];
    const datesByIssuer = Map.groupBy([firstIssuers, intermediateIssuers, lastIssuers].flatMap((issuers) => [...issuers]), ([issuer]) => issuer);
    const report = Object.keys(sizes).map((size) => ({ size, horizons: Object.entries(horizons).map(([key, years]) => {
      const cutoff = years === 1 ? "firstYearAvailabilityThrough" : "thirdYearAvailabilityThrough";
      const cohorts = [registration20, registration21, registration23].map(({ data }, index) =>
        ({ date: dates[index], outcomeAvailableThrough: data[cutoff], rows: samples[index][size][key] }));
      return { years, ...describeDates(cohorts, minimumIssuers) };
    }) }));
    console.log(JSON.stringify({ schemaVersion: 1, mode: "historical-development-cash-error-comparison",
      measure: "mean-absolute-error-pct-of-formation-revenue-per-share", dates, sizeBandsUsdMillions, minimumIssuers,
      engineSha256: reference20.data.engineSha256, sourceSha256: { september2020: reference20.sha256, march2021: reference21.sha256,
        september2023Large: reference23Large.sha256, september2023MidAndSmallSameCapitalizationRanges: reference23Adjusted.sha256 },
      distinctIssuers: datesByIssuer.size, issuersMeasuredAtMultipleDates: [...datesByIssuer.values()].filter((rows) => rows.length > 1).length,
      issuersMeasuredInDifferentBandsAcrossDates: [...datesByIssuer.values()]
        .filter((rows) => new Set(rows.map(([, size]) => size)).size > 1).length,
      disjointWindowRule: "Choose the earliest finishing available window and use the original filing-availability cutoffs.",
      report }, null, 2));
  } else {
    const repeatedAcrossSizes = [...firstIssuers].filter(([issuer, size]) => lastIssuers.has(issuer) && lastIssuers.get(issuer) !== size);
    const report = Object.keys(sizes).map((size) => ({
      size, horizons: Object.entries(horizons).map(([key, horizon]) => {
        const left = first[size][key], right = last[size][key];
        const firstMeans = means(left), lastMeans = means(right);
        return { years: horizon, byDate: [{ issuers: left.length, ...describe(firstMeans) },
          { issuers: right.length, ...describe(lastMeans) }],
          equalDateWeight: describe(equalWeight(firstMeans, lastMeans)), repeatedIssuers: repeated(left, right) };
      }),
    }));
    console.log(JSON.stringify({ schemaVersion: 1, mode: "historical-development-cash-error-comparison",
      measure: "mean-absolute-error-pct-of-formation-revenue-per-share",
      dates: [reference20.data.formation.date, reference23Adjusted.data.decisionDate],
      sizeBandsUsdMillions, engineSha256: reference20.data.engineSha256,
      sourceSha256: { september2020: reference20.sha256, september2023Large: reference23Large.sha256,
        september2023MidAndSmallSameCapitalizationRanges: reference23Adjusted.sha256 },
      issuersMeasuredInDifferentBandsAcrossDates: repeatedAcrossSizes.length, report }, null, 2));
  }
}
