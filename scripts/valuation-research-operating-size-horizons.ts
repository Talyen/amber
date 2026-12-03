import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureEngine, encode, sha256 } from "./valuation-research-engine-archive.ts";
import { deriveFundamentalForecasts, scoreFundamentalForecasts } from "./valuation-research-fundamentals.ts";
import { collectSecCheckpoint, createResearchEdgarDownload, type Target } from "./valuation-research-sec-checkpoints.ts";
import { exchangeDate } from "../src/lib/market-price.ts";

type Forecast = ReturnType<typeof deriveFundamentalForecasts>;
type Score = ReturnType<typeof scoreFundamentalForecasts>;
type Pin = { name: string; sha256: string };
type SourceVintage = { sha256: string; source: string; retrievedAt: string };
type FilingReceipt = { observedAt: string; decisionLedgerSha256: string; results: Record<string, { status: string; originalEvidence: Pin[] }> };
type RawDocument = {
  filings?: unknown;
  facts?: Record<string, Record<string, { units: Record<string, { end: string; filed: string; val: number }[]> }>>;
};
type SplitPolicy = {
  outcomeAvailabilityThrough: string; splitArchiveThrough: string; verifiedSplits?: { issuerId: string; factor: number }[];
  originalShareDocuments?: { file: string; sha256: string }[];
  [field: string]: unknown;
};
type CohortKey = "mid" | "small";
type CapitalizationRange = { minimumInclusive: number; maximumExclusive: number };
type Registration = {
  recordedAt: string; decisionDate: string; firstYearAvailabilityThrough: string; thirdYearAvailabilityThrough: string;
  cohorts: Record<CohortKey, { cohort: string; registrationSha256: string; comparisonSha256: string }>;
};

const [mode, privateArchive, workspace, archivedCollection] = process.argv.slice(2);
assert.ok(privateArchive && workspace && ["freeze", "collect", "report", "capitalization-report", "capitalization-issuer-errors"].includes(mode),
  "Supply the retrospective operation, private valuation archive and retrospective diagnostic workspace.");
const registry = readFileSync("research/valuation/operating-size-horizons-2023q3-registration.json");
const study = JSON.parse(registry.toString("utf8")) as Registration;
const firstYearObservationCutoff = `${study.firstYearAvailabilityThrough}T23:59:59.999-05:00`;
assert.equal(exchangeDate(Date.parse(firstYearObservationCutoff)), study.firstYearAvailabilityThrough);
const cohortInputs: Record<CohortKey, string> = {
  mid: "fundamentals-mdy-2023q3/expanded-price-bridge", small: "fundamentals-ijr-2023q3",
};
const digestFile = (file: string) => sha256(readFileSync(file));
function pinned<T>(file: string, expected: string) {
  const bytes = readFileSync(file);
  assert.equal(sha256(bytes), expected, file);
  return JSON.parse(bytes.toString("utf8")) as T;
}
function read<T>(file: string) {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function cohort(key: CohortKey) {
  const registration = study.cohorts[key];
  const inputs = join(privateArchive, cohortInputs[key]);
  const original = join(inputs, "retrospective-freeze");
  const oldOutcomes = join(inputs, "three-year-outcomes");
  const policyFile = join(oldOutcomes, "reconciliation-policy.json");
  const tracked = join("research/valuation/cohorts", registration.cohort);
  const originalRegistration = pinned<{ decisionDate: string; forecastSha256: string; engineSha256: string; registeredIssuers: number;
    previewSha256: string }>(
    join(original, "registration.json"), registration.registrationSha256);
  assert.equal(originalRegistration.decisionDate, study.decisionDate);
  const known = pinned<{ outcomeCollectionSha256: string; splitSourceSha256: Record<string, string>;
    reproducibleScoreSha256: string; pairedCash: unknown; pairedRevenue: unknown }>(
    join(tracked, "three-year-comparison.json"), registration.comparisonSha256);
  const originalForecasts = pinned<Forecast>(join(original, "fundamental-forecasts.json"), originalRegistration.forecastSha256);
  assert.equal(originalForecasts.rows.filter(({ anchor }) => anchor).length, originalRegistration.registeredIssuers);
  const dir = join(workspace, key);
  const newForecasts = join(dir, "one-year-forecasts.json");
  const newOutcome = join(dir, "one-year-outcomes");
  if (mode === "freeze") {
    const engine = captureEngine("src", ["lib/finance.ts"]);
    assert.equal(sha256(engine.bytes), originalRegistration.engineSha256);
    assert.equal(digestFile(join(original, "engine.json.gz")), originalRegistration.engineSha256);
    const all = deriveFundamentalForecasts(original, join(original, "evidence.jsonl"), join(original, "format-policy.json"));
    assert.deepEqual(all.rows.map(({ paths, ...row }) => ({ ...row, paths: paths.filter(({ horizon }) => horizon === 3) })),
      originalForecasts.rows);
    mkdirSync(dir, { recursive: true });
    writeFileSync(newForecasts, encode({ ...all, createdAt: study.recordedAt,
      rows: all.rows.map(({ paths, ...row }) => ({ ...row, paths: paths.filter(({ horizon }) => horizon === 1) })),
    }), { flag: "wx" });
    writeFileSync(join(dir, "freeze.json"), encode({
      studySha256: sha256(registry), originalForecastSha256: originalRegistration.forecastSha256,
      derivedForecastSha256: digestFile(newForecasts), issuerCount: originalRegistration.registeredIssuers,
    }), { flag: "wx" });
    return;
  }
  const freeze = read<{ studySha256: string; originalForecastSha256: string; derivedForecastSha256: string }>(join(dir, "freeze.json"));
  assert.equal(freeze.studySha256, sha256(registry));
  assert.equal(freeze.originalForecastSha256, originalRegistration.forecastSha256);
  const subjects = pinned<Forecast>(newForecasts, freeze.derivedForecastSha256);

  return { inputs, original, oldOutcomes, policyFile, known, newForecasts, newOutcome, subjects, freeze,
    previewSha256: originalRegistration.previewSha256 };
}

async function collect(key: CohortKey) {
  const state = cohort(key)!;
  const prior = pinned<FilingReceipt>(join(state.oldOutcomes, "receipts.json"), state.known.outcomeCollectionSha256);
  assert.equal(prior.decisionLedgerSha256, state.subjects.decisionLedgerSha256);
  const stagedSources = new Map<string, SourceVintage>();
  const oldObjects = new Set<string>();
  const archived = archivedCollection ? join(archivedCollection, key, "one-year-outcomes") : null;
  const archivedReceipt = archived ? read<{ sourceVintages: Record<string, SourceVintage>; forecastSha256: string }>(
    join(archived, "receipts.json")) : null;
  if (archivedReceipt) assert.equal(archivedReceipt.forecastSha256, state.freeze.derivedForecastSha256);
  for (const { originalEvidence } of Object.values(prior.results)) {
    for (const pin of originalEvidence) {
      assert.match(pin.name, /^CIK\d{10}(?:-submissions-\d+)?\.json$/);
      const candidate = pinned<RawDocument>(join(state.oldOutcomes, "original-objects", pin.sha256), pin.sha256);
      const endpoint = (candidate.filings ? "/submissions/" : "/api/xbrl/companyfacts/") + pin.name;
      assert.ok(candidate.filings || candidate.facts);
      const earlier = stagedSources.get(endpoint);
      assert.ok(!earlier || earlier.sha256 === pin.sha256);
      stagedSources.set(endpoint, { sha256: pin.sha256, source: "reused-original-three-year-receipt", retrievedAt: prior.observedAt });
      oldObjects.add(pin.sha256);
    }
  }
  const targets = state.subjects.rows.flatMap(({ securityId, issuerId, anchor }): Target[] =>
    issuerId && anchor ? [{ securityId, issuerId, anchor }] : []);
  const download = createResearchEdgarDownload(process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com");
  mkdirSync(state.newOutcome);
  const objects = join(state.newOutcome, "objects");
  mkdirSync(objects);
  const used = new Map<string, SourceVintage>();
  const policy = read<SplitPolicy>(state.policyFile);
  assert.equal(policy.outcomeAvailabilityThrough, study.thirdYearAvailabilityThrough);
  const splitFlags: { issuerId: string; tag: string; date: string; factor: number }[] = [];
  const collection = await collectSecCheckpoint({
    targets, horizon: 1, formationDate: study.decisionDate,
    observedAt: firstYearObservationCutoff, directory: state.newOutcome,
    async download(endpoint) {
      const old = stagedSources.get(endpoint);
      const saved = archivedReceipt?.sourceVintages[endpoint];
      if (archived) assert.ok(saved, `Offline replay is missing ${endpoint}`);
      const raw = saved ? readFileSync(join(archived!, "objects", saved.sha256)) : old ?
        readFileSync(join(state.oldOutcomes, "original-objects", old.sha256)) : await download(endpoint);
      const source = saved ?? old ?? {
        sha256: sha256(raw), source: "new-public-edgar-read", retrievedAt: new Date().toISOString(),
      };
      assert.equal(sha256(raw), source.sha256);
      used.set(endpoint, source);
      if (endpoint.startsWith("/api/")) {
        const issuerId = endpoint.split("/").at(-1)!.slice(3, -5);
        const document = JSON.parse(raw.toString("utf8")) as RawDocument;
        for (const taxonomy of Object.values(document.facts ?? {})) for (const [tag, series] of Object.entries(taxonomy)) {
          if (!/Split.*ConversionRatio/.test(tag)) continue;
          for (const rows of Object.values(series.units)) for (const { end, filed, val } of rows) {
            if (end > study.decisionDate && end <= study.firstYearAvailabilityThrough &&
                filed <= study.firstYearAvailabilityThrough && val !== 0 && val !== 1) {
              splitFlags.push({ issuerId, tag, date: end, factor: val });
            }
          }
        }
      }
      return raw;
    },
    retainOriginal(bytes) {
      const digest = sha256(bytes);
      const file = join(objects, digest);
      if (existsSync(file)) {
        assert.equal(digestFile(file), digest);
        return;
      }
      const reference = archived ? join(archived, "objects", digest) : oldObjects.has(digest) ?
        join(state.oldOutcomes, "original-objects", digest) : null;
      if (reference) {
        try {
          linkSync(reference, file);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        }
      }
      writeFileSync(file, bytes, { flag: "wx" });
    },
  });
  assert.ok(splitFlags.every(({ issuerId, factor }) =>
    policy.verifiedSplits?.some((event) => event.issuerId === issuerId && event.factor === factor)),
  "New filed split flags require independent confirmation before cash-per-share scoring.");
  const issuerBySecurity = new Map(targets.map(({ securityId, issuerId }) => [securityId, issuerId]));
  const measuredByIssuer = new Map(collection.rows.map((row) => [issuerBySecurity.get(row.securityId)!, row]));
  const attachments = Object.fromEntries(collection.rows.map(({ securityId, actuals }) => [securityId, actuals!]));
  const receipt = {
    decisionLedgerSha256: state.subjects.decisionLedgerSha256, forecastSha256: state.freeze.derivedForecastSha256,
    originalReceiptSha256: state.known.outcomeCollectionSha256, observationCutoff: firstYearObservationCutoff,
    sourceVintages: Object.fromEntries([...used].sort()),
    splitFlags: splitFlags.sort((a, b) => a.issuerId.localeCompare(b.issuerId) || a.date.localeCompare(b.date)),
    results: Object.fromEntries(collection.receipt.map(({ issuerId, status, missingSecurities, evidence, targetAccessions }) => {
      const measured = measuredByIssuer.get(issuerId);
      return [issuerId, { status: measured ? "available" : status, originalEvidence: evidence, targetAccessions,
        missingSecurities, sources: measured?.actuals!.filings.map(({ name }) => name) ?? [] }];
    })),
    attachments, issuerStatuses: collection.issuerStatuses,
  };
  assert.equal(Object.keys(receipt.results).length, targets.length);
  writeFileSync(join(state.newOutcome, "receipts.json"), encode(receipt), { flag: "wx" });
  writeFileSync(join(state.newOutcome, "reconciliation-policy.json"), encode({
    ...policy, outcomeAvailabilityThrough: study.firstYearAvailabilityThrough,
  }), { flag: "wx" });
  return { size: key, registered: targets.length, statuses: collection.issuerStatuses, newReads: [...used.values()]
    .filter(({ source }) => source === "new-public-edgar-read").length };
}

function verifyOutcomeSources(key: CohortKey) {
  const state = cohort(key)!;
  const policy = read<SplitPolicy>(state.policyFile);
  for (const { file, sha256 } of policy.originalShareDocuments ?? []) {
    assert.match(file, /^[a-z0-9.-]+$/);
    assert.equal(digestFile(join(state.oldOutcomes, "share-documents", file)), sha256);
  }
  const newFile = join(state.newOutcome, "receipts.json");
  const receipt = read<{ attachments: Record<string, { filings: Pin[]; companyFacts: Pin }>;
    sourceVintages: Record<string, { sha256: string; source: string }>; issuerStatuses: Record<string, number> }>(newFile);
  for (const { sha256 } of Object.values(receipt.sourceVintages)) assert.equal(digestFile(join(state.newOutcome, "objects", sha256)), sha256);
  for (const { filings, companyFacts } of Object.values(receipt.attachments)) {
    for (const pin of [...filings, companyFacts]) {
      assert.match(pin.name, /^CIK\d{10}\.json(?:\.gz)?$/);
      assert.equal(digestFile(join(state.newOutcome, pin.name)), pin.sha256);
    }
  }
  assert.deepEqual(read(join(state.newOutcome, "reconciliation-policy.json")), {
    ...policy, outcomeAvailabilityThrough: study.firstYearAvailabilityThrough,
  });
  return { state, receipt, derivedOutcomeReceiptSha256: digestFile(newFile) };
}

function pairedCash(score: Score, horizon: 1 | 3) {
  const values = score.rows.flatMap(({ issuerId, paths, actuals, anchor }) => {
    const path = paths.find((item) => item.horizon === horizon);
    const actual = actuals.find((item) => item.horizon === horizon);
    const observed = actual?.cashFlowPerFormationShare;
    const scale = anchor?.revenuePerShare;
    if (!issuerId || !path || observed == null || scale == null || scale <= 0) return [];
    const forecasts = [path.forecastCash, path.persistenceCash, path.normalizedCash];
    if (forecasts.some((value) => value === null || !Number.isFinite(value))) return [];
    const [incumbent, persistence, normalized] = forecasts.map((value) => 100 * Math.abs(value! - observed) / scale);
    return [{ issuerId, incumbent, persistence, normalized }];
  });
  assert.equal(new Set(values.map(({ issuerId }) => issuerId)).size, values.length);
  assert.equal(values.length, score.aggregate.find((row) => row.horizon === horizon)!.metrics["cash-flow-per-share"].pairedRows);
  return values;
}

function compare(key: CohortKey, capitalization?: CapitalizationRange, includeIssuerErrors = false) {
  const { state, receipt, derivedOutcomeReceiptSha256 } = verifyOutcomeSources(key);
  const splitSource = join(state.inputs, "three-year-splits");
  const one = scoreFundamentalForecasts(state.newForecasts, state.newOutcome, state.newOutcome, splitSource,
    join(state.newOutcome, "reconciliation-policy.json"));
  const three = scoreFundamentalForecasts(join(state.original, "fundamental-forecasts.json"), state.oldOutcomes,
    state.oldOutcomes, splitSource, state.policyFile);
  assert.deepEqual(one.marketSha256, state.known.splitSourceSha256);
  assert.deepEqual(three.marketSha256, state.known.splitSourceSha256);
  const { createdAt, ...oldScore } = three;
  assert.ok(createdAt);
  assert.equal(sha256(JSON.stringify(oldScore)), state.known.reproducibleScoreSha256);
  const metricsOne = one.aggregate.find(({ horizon }) => horizon === 1)!.metrics;
  const metricsThree = three.aggregate.find(({ horizon }) => horizon === 3)!.metrics;
  assert.deepEqual(metricsThree["cash-flow-per-share"], state.known.pairedCash);
  assert.deepEqual(metricsThree.revenue, state.known.pairedRevenue);
  const first = pairedCash(one, 1), third = pairedCash(three, 3);
  const firstIssuers = new Set(first.map(({ issuerId }) => issuerId));
  const thirdIssuers = new Set(third.map(({ issuerId }) => issuerId));
  const intersection = [first.filter(({ issuerId }) => thirdIssuers.has(issuerId)),
    third.filter(({ issuerId }) => firstIssuers.has(issuerId))];
  assert.equal(intersection[0].length, intersection[1].length);
  const mean = (items: number[]) => items.length ? items.reduce((sum, value) => sum + value, 0) / items.length : null;
  const summarize = (items: typeof first) => ({
    issuers: items.length, maePctOfFormationRevenuePerShare: Object.fromEntries((["incumbent", "persistence", "normalized"] as const)
      .map((model) => [model, mean(items.map((row) => row[model]))])),
    incumbentMinusControlMae: Object.fromEntries((["persistence", "normalized"] as const).map((model) => {
      const differences = items.map((row) => row.incumbent - row[model]);
      const omissions = differences.flatMap((_, index) => mean(differences.filter((_, position) => position !== index)) ?? []);
      return [model, { mean: mean(differences), leaveOneIssuerOut: omissions.length ?
        { low: Math.min(...omissions), high: Math.max(...omissions) } : null }];
    })),
  });
  let capitalizationSensitivity;
  if (capitalization) {
    const preview = pinned<{ candidates: { issuerId: string; securityId: string; snapshot: { marketCap: number } }[] }>(
      join(state.inputs, "expanded-formation", "forecasts.json"), state.previewSha256);
    const registered = new Map(state.subjects.rows.flatMap(({ anchor, issuerId, securityId }) =>
      anchor && issuerId ? [[issuerId, securityId]] : []));
    assert.equal(preview.candidates.length, registered.size);
    assert.ok(preview.candidates.every(({ issuerId, securityId, snapshot }) => registered.get(issuerId) === securityId &&
      Number.isFinite(snapshot.marketCap) && snapshot.marketCap > 0));
    const withinRange = new Set(preview.candidates.filter(({ snapshot }) => snapshot.marketCap >= capitalization.minimumInclusive &&
      snapshot.marketCap < capitalization.maximumExclusive).map(({ issuerId }) => issuerId));
    const oneYear = intersection[0].filter(({ issuerId }) => withinRange.has(issuerId));
    const threeYears = intersection[1].filter(({ issuerId }) => withinRange.has(issuerId));
    capitalizationSensitivity = { rangeUsdMillions: capitalization, inputForecastSha256: state.previewSha256,
      frozenInRange: withinRange.size, originalCommonCashIssuers: intersection[0].length,
      oneYear: summarize(oneYear), threeYears: summarize(threeYears),
      ...(includeIssuerErrors ? { issuerErrors: { oneYear, threeYears } } : {}) };
  }
  return { coverage: { frozen: state.subjects.rows.filter(({ anchor }) => anchor).length, oneYear: first.length,
    threeYears: third.length, both: intersection[0].length },
    exactInputs: { oneYearForecastSha256: state.freeze.derivedForecastSha256, oneYearOutcomeReceiptSha256: derivedOutcomeReceiptSha256,
      threeYearForecastSha256: state.freeze.originalForecastSha256, threeYearOutcomeReceiptSha256: state.known.outcomeCollectionSha256,
      oneYearFilingSha256: one.filingSha256, oneYearFactSha256: one.factSha256 },
    oneYearCollection: receipt.issuerStatuses,
    available: { oneYear: { cash: metricsOne["cash-flow-per-share"], revenue: metricsOne.revenue },
      threeYears: { cash: metricsThree["cash-flow-per-share"], revenue: metricsThree.revenue } },
    sameIssuerSample: { oneYear: summarize(intersection[0]), threeYears: summarize(intersection[1]) },
    ...(capitalizationSensitivity ? { capitalizationSensitivity } : {}),
  };
}

if (mode === "freeze") {
  for (const key of ["mid", "small"] as const) cohort(key);
  console.log(JSON.stringify({ status: "pinned-existing-forecast-derivation", studySha256: sha256(registry) }));
} else if (mode === "collect") {
  for (const key of ["mid", "small"] as const) console.log(JSON.stringify(await collect(key)));
} else if (mode === "capitalization-report" || mode === "capitalization-issuer-errors") {
  const bounds = "research/valuation/operating-size-horizons-2020q3-registration.json";
  const { funds } = read<{ funds: Record<"MDY" | "IJR", { formationRegistration: { marketCapRangeUsdMillions: CapitalizationRange } }> }>(bounds);
  const includeIssuerErrors = mode === "capitalization-issuer-errors";
  console.log(JSON.stringify({ schemaVersion: 1, decisionDate: study.decisionDate, comparisonStudySha256: sha256(registry),
    capitalizationRegistrationSha256: digestFile(bounds),
    midCap: compare("mid", funds.MDY.formationRegistration.marketCapRangeUsdMillions, includeIssuerErrors).capitalizationSensitivity,
    smallCap: compare("small", funds.IJR.formationRegistration.marketCapRangeUsdMillions, includeIssuerErrors).capitalizationSensitivity,
  }, null, 2));
} else {
  console.log(JSON.stringify({
    schemaVersion: 1, studySha256: sha256(registry), decisionDate: study.decisionDate, cutoff: study.firstYearAvailabilityThrough,
    midCap: compare("mid"), smallCap: compare("small"),
  }, null, 2));
}
