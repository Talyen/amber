import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";
import { isExportDeclaration, isImportDeclaration, isStringLiteral, SyntaxKind } from "typescript/ast";
import { collectImportedFiles, withTsSourceParser } from "./ts-source-parse.ts";
import { compareForecasts, isDate, panelWindow, prepareBacktestBaseline, primaryMetrics, readObservations } from "./valuation-backtest-metrics.ts";
import type { BacktestEngine, PrimaryMetric } from "./valuation-backtest-metrics.ts";
import { frozenResearchForecasts, qualifyResearch, readDecisionRule, researchDecisionFingerprint, validationInventoryCoverage,
  type DecisionRule } from "./valuation-research-gate.ts";
import { readResearchPanel } from "./valuation-research-panel.ts";

interface Window { from: string; through: string }
interface Model { digest: string; files: Record<string, string> }
interface Reservation extends Window {
  digest: string;
  claimedBy?: string;
  status?: "claimed-unresolved" | "sealed" | "spent";
  inventory?: { sha256: string; decisions: string; calendarSha256?: string };
  registeredBundle?: string;
  spentAt?: string;
}
interface Trial {
  baseline: Model;
  candidate: Model;
  change: string;
  primaryMetric: PrimaryMetric;
  development: Window & { digest: string };
  availableReservations: string[];
  runtime: string;
  scorerDigest: string;
}
interface Ledger {
  baselines: Record<string, Model>;
  trials: Record<string, Trial>;
  reservations: Record<string, Reservation>;
  batches?: Record<string, { fingerprint: string; trials: string[] }>;
  bundles?: Record<string, TrialBundle>;
  qualifications?: Record<string, Window & { sha256: string }>;
}

interface TrialBundle {
  reservation: string;
  baseline: Model;
  candidates: { id: string; model: Model; change: string; rule: DecisionRule }[];
  developmentDigest: string;
  runtime: string;
  scorerDigest: string;
  historyDigest: string;
  registeredAt: string;
}

const repo = fileURLToPath(new URL("../", import.meta.url));
const entry = "lib/finance.ts";
const historyBytes = readFileSync(resolve(repo, "research/valuation/history.json"));
const history = JSON.parse(historyBytes.toString("utf8")) as {
  reservations: Record<string, Reservation>;
  development: Window[];
  recordedDevelopmentPanels: Record<string, string>;
  consumedOutcomePanels: Record<string, string>;
};
const usage = `Amber valuation experiments

  pin <baseline> [--source <src directory>]
  run <trial> --baseline <baseline> --panel <panel.json> --change '<one economic hypothesis>'
      [--metric ${primaryMetrics.join("|")}] [--source <src directory>]
  batch <name> --baseline <baseline> --plan <plan.json> [--metric ${primaryMetrics.join("|")}]
  reserve <validation-set> --sha256 <panel hash> --from <YYYY-MM-DD> --through <YYYY-MM-DD> --inventory <decision-only-panel.json>
  register <bundle> --reservation <validation-set> --baseline <baseline> --plan <plan.json>
  qualify <bundle> --panel <development-panel.json>
  validate <bundle> --reservation <validation-set> --panel <sealed-panel.json>

Use --store <directory> to locate the ledger (default .valuation-backtest/ in Amber).
Run project commands with pnpm backtest:valuation.`;

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const overlapping = (a: Window, b: Window) => a.from <= b.through && b.from <= a.through;
function scorerDigest() {
  const localSources = new Map<string, string>();
  withTsSourceParser((parse) => {
    const collect = (path: string) => {
      const key = relative(repo, path);
      if (localSources.has(key)) return;
      const source = readFileSync(path, "utf8");
      localSources.set(key, hash(source));
      for (const statement of parse(path, source).statements) {
        const runtimeImport = isImportDeclaration(statement) && statement.importClause?.phaseModifier !== SyntaxKind.TypeKeyword;
        const runtimeExport = isExportDeclaration(statement) && !statement.isTypeOnly;
        if ((runtimeImport || runtimeExport) && statement.moduleSpecifier &&
            isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.startsWith(".")) {
          collect(resolve(dirname(path), statement.moduleSpecifier.text));
        }
      }
    };
    collect(fileURLToPath(import.meta.url));
  });
  return hash(JSON.stringify({ typescript: ts.version, files: [...localSources.entries()].sort(([a], [b]) => a.localeCompare(b)) }));
}

function requireValue(value: string | undefined, option: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`Missing ${option}.`);
  return trimmed;
}

function identifier(id: string | undefined, label: string): string {
  const name = requireValue(id, label);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error(`Use a lowercase name for ${label}.`);
  return name;
}

function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

function freezeModel(root: string, store: string): Model {
  const sources = new Map<string, Buffer>();
  withTsSourceParser((parse) => {
    function collect(path: string) {
      const key = relative(root, path);
      if (key.startsWith("../") || isAbsolute(key)) throw new Error(`Model dependency escapes the source directory: ${key}`);
      if (sources.has(key)) return;
      const contents = readFileSync(path);
      sources.set(key, contents);
      for (const fileName of collectImportedFiles(parse, path, contents.toString("utf8"))) {
        if (!fileName.startsWith(".")) throw new Error(`Model dependency must be bundled with its source: ${fileName}`);
        collect(resolve(dirname(path), fileName));
      }
    }

    collect(resolve(root, entry));
  });
  const files = Object.fromEntries([...sources.keys()].sort().map((key) => [key, hash(sources.get(key)!)]));
  const digest = hash(JSON.stringify(files));
  for (const [key, contents] of sources) {
    const target = resolve(store, "models", digest, key);
    mkdirSync(dirname(target), { recursive: true });
    if (!existsSync(target)) writeFileSync(target, contents, { flag: "wx" });
  }
  return { digest, files };
}

async function loadModel(model: Model, store: string): Promise<BacktestEngine> {
  const root = resolve(store, "models", model.digest);
  if (model.digest !== hash(JSON.stringify(model.files))) throw new Error("Model manifest does not match its hash.");
  for (const [key, digest] of Object.entries(model.files)) {
    if (hash(readFileSync(resolve(root, key))) !== digest) throw new Error(`Frozen source was modified: ${key}`);
  }
  const engine = await import(pathToFileURL(resolve(root, entry)).href) as BacktestEngine;
  for (const key of ["computeGroundedDefaultDcf", "buildScenarioBasis", "getScenarioDefaults", "computeScenarioProjection"] as const) {
    if (typeof engine[key] !== "function") throw new Error(`Frozen model is missing ${key}.`);
  }
  return engine;
}

function loadPanel(path: string | undefined, expectedDigest?: string, prohibitedDigests: ReadonlySet<string> = new Set()) {
  const bytes = readFileSync(resolve(requireValue(path, "--panel")));
  const digest = hash(bytes);
  if (prohibitedDigests.has(digest)) throw new Error("Panel matches a registered validation set by hash.");
  if (expectedDigest && digest !== expectedDigest) throw new Error("Panel hash does not match the registered validation set.");
  const raw: unknown = JSON.parse(bytes.toString("utf8"));
  const research = raw && typeof raw === "object" && "schemaVersion" in raw && raw.schemaVersion === 2
    ? readResearchPanel(raw) : null;
  const panel = research?.observations ?? readObservations(raw);
  return { panel, calendar: research?.calendar ?? null, calendarSha256: research?.calendarSha256 ?? null,
    info: { ...panelWindow(panel), digest } };
}

function loadDevelopmentPanel(path: string | undefined, store: string, ledger: Ledger) {
  const resolved = realpathSync(resolve(requireValue(path, "--panel")));
  for (const protectedRoot of [resolve(repo, ".valuation-backtest", "holdouts"), resolve(store, "holdouts")]) {
    if (!existsSync(protectedRoot)) continue;
    const parent = relative(realpathSync(protectedRoot), resolved);
    if (parent === "" || (!isAbsolute(parent) && parent !== ".." && !parent.startsWith("../"))) {
      throw new Error("Use only development panels for this command.");
    }
  }
  const protectedSets = Object.entries(ledger.reservations).filter(([, set]) => set.status !== "spent");
  const loaded = loadPanel(resolved, undefined, new Set(protectedSets.map(([, set]) => set.digest)));
  const recordedDevelopment = Object.hasOwn(history.recordedDevelopmentPanels, loaded.info.digest);
  if (protectedSets.some(([name, set]) => overlapping(loaded.info, set) &&
    !(recordedDevelopment && Object.hasOwn(history.reservations, name)))) {
    throw new Error("Development dates overlap a registered validation set.");
  }
  return loaded;
}

function developmentTrial(ledger: Ledger, baseline: Model, candidate: Model, change: string,
  primaryMetric: PrimaryMetric, development: Trial["development"], scorer = scorerDigest()): Trial {
  return { baseline, candidate, change, primaryMetric, development, runtime: process.version,
    availableReservations: Object.keys(ledger.reservations)
      .filter((key) => !ledger.reservations[key].claimedBy && ledger.reservations[key].status !== "spent"),
    scorerDigest: scorer };
}

function trialInputs(ledger: Ledger, baselineName: string | undefined, metric: string | undefined) {
  const name = identifier(baselineName, "--baseline");
  if (!Object.hasOwn(ledger.baselines, name)) throw new Error(`Unknown baseline: ${name}`);
  const primaryMetric = (metric ?? "cash-flow-per-share") as PrimaryMetric;
  if (!primaryMetrics.includes(primaryMetric)) throw new Error(`Unknown primary metric: ${primaryMetric}`);
  return { baseline: ledger.baselines[name], primaryMetric };
}

function changedFiles(baseline: Model, candidate: Model) {
  return [...new Set([...Object.keys(baseline.files), ...Object.keys(candidate.files)])].sort()
    .filter((key) => baseline.files[key] !== candidate.files[key]);
}

function percent(value: number | null) {
  return value === null ? "unavailable" : value.toFixed(2);
}

async function score(store: string, id: string, trial: Trial, loaded: ReturnType<typeof loadPanel>,
  batch?: { prepared: ReturnType<typeof prepareBacktestBaseline>; candidate: BacktestEngine }) {
  const [baseline, candidate] = batch ? [batch.prepared.engine, batch.candidate]
    : await Promise.all([loadModel(trial.baseline, store), loadModel(trial.candidate, store)]);
  const metrics = compareForecasts(loaded.panel, baseline, candidate, trial.primaryMetric, batch?.prepared);
  const role = "development";
  const output = resolve(store, "reports", `${id}.json`);
  writeJson(output, {
    id, role, formatVersion: 2, panel: loaded.info,
    ...trial,
    changedFiles: changedFiles(trial.baseline, trial.candidate),
    metrics,
  });
  if (batch) {
    const operatingWindow = metrics.operatingCashReturnWindow.averageHorizonError;
    if (trial.primaryMetric === "return-window-error" && operatingWindow.paired) {
      console.log(`${id} operating 3/5/7 MAE ${percent(operatingWindow.baselineMae)} → ${percent(operatingWindow.candidateMae)} (${operatingWindow.paired} paired). Cash yield ${percent(operatingWindow.benchmarkMae ?? null)}, flat 10% ${percent(operatingWindow.fixedTenPercentMae)}.`);
      return metrics;
    }
    console.log(`${id} ${trial.primaryMetric} MAE ${percent(metrics.primary.baselineMae)} → ${percent(metrics.primary.candidateMae)} (${metrics.primary.paired} paired)`);
    return metrics;
  }
  console.log(`${id} (${role}), ${metrics.observations} rows / ${metrics.issuers} issuers`);
  console.log(`${trial.primaryMetric} MAE ${percent(metrics.primary.baselineMae)} → ${percent(metrics.primary.candidateMae)} (${metrics.primary.paired} paired)`);
  const operating = metrics.horizonChecks[5].operatingCashReturn;
  if (operating.paired) {
    console.log(`Five-year operating-company return MAE (${operating.paired} paired). Cash yield and mature growth ${percent(operating.benchmarkMae)}, baseline ${percent(operating.baselineMae)}, candidate ${percent(operating.candidateMae)}, flat 10% ${percent(operating.fixedTenPercentMae)}.`);
  }
  const window = metrics.operatingCashReturnWindow;
  if (window.averageHorizonError.paired) {
    const scores = window.averageHorizonError;
    console.log(`Years 3, 5 and 7 operating-company average MAE (${scores.paired} paired, ${window.formationCount} formations). Cash yield and mature growth ${percent(scores.benchmarkMae ?? null)}, baseline ${percent(scores.baselineMae)}, candidate ${percent(scores.candidateMae)}, flat 10% ${percent(scores.fixedTenPercentMae)}.`);
  }
  console.log(`Coverage ${metrics.coverage.baseline} → ${metrics.coverage.candidate}`);
  console.log(`Quote sensitivity ${metrics.priceIndependence.baselineViolations} → ${metrics.priceIndependence.candidateViolations}. Ticker sensitivity ${metrics.issuerIndependence.baselineIssuerSensitive} → ${metrics.issuerIndependence.candidateIssuerSensitive} (${metrics.issuerIndependence.newlyIssuerSensitive} new).`);
  console.log(output);
  return metrics;
}

async function runBatch(id: string, file: string | undefined, store: string, ledgerPath: string, ledger: Ledger,
  baseline: Model, primaryMetric: PrimaryMetric) {
  const planPath = resolve(requireValue(file, "--plan"));
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  const directory = dirname(planPath);
  const readEntries = (entries: unknown, kind: string, fields: string[]) => {
    if (!Array.isArray(entries) || !entries.length) throw new Error(`The plan needs a nonempty ${kind} array.`);
    const names = new Set<string>();
    return entries.map((value) => {
      if (!value || typeof value !== "object" || typeof value.id !== "string" ||
          fields.some((key) => typeof value[key] !== "string" || !value[key].trim())) {
        throw new Error(`Each ${kind} entry needs an id and ${fields.join(", ")}.`);
      }
      const name = identifier(value.id, kind);
      if (names.has(name)) throw new Error(`Duplicate ${kind} id: ${name}`);
      names.add(name);
      return value as Record<string, string>;
    });
  };
  const candidates = readEntries(plan?.candidates, "candidate", ["source", "change"]);
  const panels = readEntries(plan?.panels, "panel", ["path"]).map((item) => ({ id: item.id,
    loaded: loadDevelopmentPanel(resolve(directory, item.path), store, ledger) }));
  const scorer = scorerDigest();
  const specs = candidates.flatMap((item) => {
    const candidate = freezeModel(resolve(directory, item.source), store);
    return panels.map((panel) => ({ id: identifier(`${id}-${item.id}-${panel.id}`, "batch trial"),
      loaded: panel.loaded,
      trial: developmentTrial(ledger, baseline, candidate, item.change.trim(), primaryMetric, panel.loaded.info, scorer) }));
  });
  const ids = specs.map((spec) => spec.id);
  if (new Set(ids).size !== ids.length) throw new Error("Candidate and panel ids produce duplicate trial names.");
  const fingerprint = hash(JSON.stringify(specs.map(({ id, trial }) => [id, { ...trial, availableReservations: [] }])));
  const stored = ledger.batches && Object.hasOwn(ledger.batches, id) ? ledger.batches[id] : undefined;
  const engines = new Map<string, BacktestEngine>();
  const models = new Map([baseline, ...specs.map((spec) => spec.trial.candidate)].map((model) => [model.digest, model]));
  if (stored) {
    if (stored.fingerprint !== fingerprint || ids.some((name, index) => stored.trials[index] !== name || !Object.hasOwn(ledger.trials, name))) {
      throw new Error("The batch inputs have changed. Use the frozen plan or a new batch name.");
    }
  } else if (ids.some((name) => Object.hasOwn(ledger.trials, name))) {
    throw new Error("A batch trial name already exists.");
  }
  for (const [digest, model] of models) engines.set(digest, await loadModel(model, store));
  if (!stored) {
    for (const spec of specs) ledger.trials[spec.id] = spec.trial;
    ledger.batches ??= {};
    ledger.batches[id] = { fingerprint, trials: ids };
    writeJson(ledgerPath, ledger);
  }
  let completed = 0;
  const forecasts = new Map<ReturnType<typeof loadPanel>, ReturnType<typeof prepareBacktestBaseline>>();
  for (const spec of specs) {
    const trial = ledger.trials[spec.id];
    const priorReport = resolve(store, "reports", `${spec.id}.json`);
    if (stored && existsSync(priorReport)) {
      const saved = JSON.parse(readFileSync(priorReport, "utf8"));
      if (saved.id !== spec.id || saved.role !== "development" || saved.panel?.digest !== trial.development.digest ||
          saved.scorerDigest !== trial.scorerDigest || saved.baseline?.digest !== trial.baseline.digest ||
          saved.candidate?.digest !== trial.candidate.digest) throw new Error(`Batch report does not match its frozen trial: ${spec.id}`);
      continue;
    }
    let prepared = forecasts.get(spec.loaded);
    if (!prepared) {
      prepared = prepareBacktestBaseline(spec.loaded.panel, engines.get(baseline.digest)!);
      forecasts.set(spec.loaded, prepared);
    }
    await score(store, spec.id, trial, spec.loaded, { prepared, candidate: engines.get(trial.candidate.digest)! });
    completed++;
  }
  console.log(`Batch ${id}: ${completed} scored, ${specs.length - completed} already complete (${specs.length} total).`);
}

function reserveInventory(path: string, store: string, window: Window) {
  const loaded = loadPanel(path);
  const { panel, info, calendarSha256 } = loaded;
  if (!calendarSha256 || info.from !== window.from || info.through > window.through || panel.some(({ research, results }) =>
    research?.entryStatus !== "unresolved" || Object.keys(results).length > 0)) {
    throw new Error("The reservation inventory must cover the registered formation window without fills or outcomes.");
  }
  const sha256 = info.digest;
  const decisions = researchDecisionFingerprint(panel);
  const destination = resolve(store, "inventories", `${sha256}.json`);
  mkdirSync(dirname(destination), { recursive: true });
  const bytes = readFileSync(resolve(path));
  if (hash(bytes) !== sha256) throw new Error("Reservation inventory changed during registration.");
  if (!existsSync(destination)) writeFileSync(destination, bytes, { flag: "wx" });
  return { sha256, decisions, calendarSha256 };
}

function bundleFor(ledger: Ledger, id: string) {
  const bundle = ledger.bundles && Object.hasOwn(ledger.bundles, id) ? ledger.bundles[id] : undefined;
  if (!bundle) throw new Error(`Unknown preregistered bundle ${id}. Legacy trials cannot authorize unsealing.`);
  if (bundle.runtime !== process.version || bundle.scorerDigest !== scorerDigest() || bundle.historyDigest !== hash(historyBytes)) {
    throw new Error("The registered scorer, inventory history, or runtime changed.");
  }
  return bundle;
}

function readBundlePlan(file: string | undefined, store: string) {
  const planPath = resolve(requireValue(file, "--plan"));
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as {
    schemaVersion: unknown; developmentSha256: unknown;
    candidates?: { id?: string; source?: string; change?: string; rule: unknown }[];
  };
  if (plan.schemaVersion !== 2 || typeof plan.developmentSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(plan.developmentSha256) || !Array.isArray(plan.candidates) || !plan.candidates.length) {
    throw new Error("The registration needs a version 2 plan, development hash and at least one candidate.");
  }
  const ids = new Set<string>();
  const candidates = plan.candidates.map((candidate) => {
    const id = identifier(candidate.id, "candidate id");
    if (ids.has(id)) throw new Error(`Duplicate candidate in the same bundle: ${id}.`);
    ids.add(id);
    return { id, rule: readDecisionRule(candidate.rule), change: requireValue(candidate.change, "economic change"),
      model: freezeModel(resolve(dirname(planPath), requireValue(candidate.source, "candidate source")), store) };
  });
  return { candidates, developmentDigest: plan.developmentSha256 };
}

async function evaluateBundle(bundle: TrialBundle, panel: ReturnType<typeof loadPanel>, store: string,
  members = bundle.candidates) {
  const baseline = await loadModel(bundle.baseline, store);
  const prepared = prepareBacktestBaseline(panel.panel, baseline);
  return Promise.all(members.map(async (member) => {
    const candidate = await loadModel(member.model, store);
    const primary = member.rule.metric === "stock-ranking" ? "return-error" : member.rule.metric;
    const metrics = compareForecasts(panel.panel, baseline, candidate, primary, prepared);
    return { id: member.id, modelDigest: member.model.digest, metrics, decision: qualifyResearch(member.rule, metrics) };
  }));
}

async function qualifyBundle(store: string, ledger: Ledger, ledgerPath: string, id: string, path: string | undefined) {
  const bundle = bundleFor(ledger, id);
  const reservation = ledger.reservations[bundle.reservation];
  if (reservation.status === "spent") throw new Error("Validation set has already been scored or opened.");
  if (ledger.qualifications?.[id]) throw new Error("The bundle already has a frozen development decision.");
  const development = loadDevelopmentPanel(path, store, ledger);
  if (development.info.digest !== bundle.developmentDigest || development.panel.some(({ research }) => !research)) {
    throw new Error("Development must use the registered version 2 panel.");
  }
  const results = await evaluateBundle(bundle, development, store);
  const receipt = {
    schemaVersion: 2, role: "development-qualification", bundle: id, bundleSha256: hash(JSON.stringify(bundle)),
    data: development.info, qualifiedAt: new Date().toISOString(), results,
  };
  const output = resolve(store, "qualifications", `${id}.json`);
  writeJson(output, receipt);
  ledger.qualifications ??= {};
  ledger.qualifications[id] = { from: development.info.from, through: development.info.through, sha256: hash(readFileSync(output)) };
  writeJson(ledgerPath, ledger);
  console.log(`${id}: ${results.filter(({ decision }) => decision.passed).length} of ${results.length} candidates passed development. ${output}`);
}

async function validateBundle(store: string, ledger: Ledger, ledgerPath: string, id: string, name: string, path: string | undefined) {
  if (Object.hasOwn(history.reservations, name)) throw new Error("Use the preserved historical reservation record.");
  const set = ledger.reservations[name];
  if (!set) throw new Error(`Unknown reservation: ${name}`);
  if (set.status === "spent") throw new Error("Validation set has already been scored or opened.");
  if (set.status === "claimed-unresolved" || set.claimedBy || !set.inventory || set.registeredBundle !== id) {
    throw new Error("The reservation has no matching preregistered bundle and outcome-blind inventory.");
  }
  const bundle = bundleFor(ledger, id);
  if (bundle.reservation !== name) throw new Error("The bundle was registered for a different reservation.");
  const qualificationHash = ledger.qualifications?.[id]?.sha256;
  if (!qualificationHash) throw new Error("Complete the preregistered development gate before opening sealed outcomes.");
  const receipt = readFileSync(resolve(store, "qualifications", `${id}.json`));
  if (hash(receipt) !== qualificationHash) throw new Error("The recorded development decision was modified.");
  const qualified = JSON.parse(receipt.toString("utf8")) as {
    role: string; bundleSha256: string; data: ReturnType<typeof loadPanel>["info"];
    results: Awaited<ReturnType<typeof evaluateBundle>>;
  };
  if (qualified.role !== "development-qualification" || qualified.bundleSha256 !== hash(JSON.stringify(bundle)) ||
      qualified.data.digest !== bundle.developmentDigest || overlapping(qualified.data, set) ||
      qualified.results.length !== bundle.candidates.length) {
    throw new Error("The development decision does not match its preregistration.");
  }
  const passing = bundle.candidates.filter((member, index) => {
    const report = qualified.results[index];
    if (report.id !== member.id || report.modelDigest !== member.model.digest ||
        JSON.stringify(report.decision) !== JSON.stringify(qualifyResearch(member.rule, report.metrics))) {
      throw new Error("The recorded development pass is inconsistent.");
    }
    return report.decision.passed;
  });
  if (!passing.length) throw new Error("No candidate passed the complete development gate. The reservation remains sealed.");
  const inventory = loadPanel(resolve(store, "inventories", `${set.inventory.sha256}.json`), set.inventory.sha256);
  if (!inventory.calendar || !inventory.calendarSha256 ||
      (set.inventory.calendarSha256 && inventory.calendarSha256 !== set.inventory.calendarSha256) ||
      researchDecisionFingerprint(inventory.panel) !== set.inventory.decisions) {
    throw new Error("The reserved decision inventory changed.");
  }
  const calendar = inventory.calendar;
  const frozen = (await evaluateBundle(bundle, inventory, store, passing)).map(({ id: member, metrics }, index) => ({
    member, forecasts: frozenResearchForecasts(metrics), preflight: validationInventoryCoverage(passing[index].rule, metrics, calendar, set.through),
  }));
  const freezePath = resolve(store, "validation-forecasts", `${name}.json`);
  writeJson(freezePath, { bundle: id, bundleSha256: qualified.bundleSha256,
    input: { ...set.inventory, calendarSha256: inventory.calendarSha256 }, candidates: frozen });
  const forecastSha256 = hash(readFileSync(freezePath));
  const eligible = passing.filter((_, index) => frozen[index].preflight.possible);
  if (!eligible.length) {
    const reasons = frozen.map(({ member, preflight }) => `${member}: ${preflight.failed.join(", ")}`).join("; ");
    throw new Error(`Validation inventory cannot meet the registered coverage rules. Reservation remains sealed. ${reasons}`);
  }
  const excludedBeforeOpen = frozen.filter(({ preflight }) => !preflight.possible).map(({ member, preflight }) => ({ member, preflight }));
  const outcomePath = resolve(requireValue(path, "--panel"));
  if (!statSync(outcomePath).isFile()) throw new Error("The custodian's sealed panel must be a file.");
  // Retire the reservation at first access, including a corrupt or incomplete
  // delivery. A different bundle cannot get another look at the same payoffs.
  set.status = "spent";
  set.claimedBy = id;
  set.spentAt = new Date().toISOString();
  writeJson(ledgerPath, ledger);
  const sealed = loadPanel(outcomePath, set.digest);
  if (sealed.calendarSha256 !== inventory.calendarSha256) {
    throw new Error("The opened panel disagrees with the exchange schedule pinned in the reserved inventory.");
  }
  if (sealed.info.from !== set.from || sealed.info.through !== set.through ||
      researchDecisionFingerprint(sealed.panel) !== set.inventory.decisions) {
    throw new Error("The opened panel disagrees with the reserved formation inputs or outcome dates.");
  }
  const results = await evaluateBundle(bundle, sealed, store, eligible);
  const frozenByCandidate = new Map(frozen.map(({ member, forecasts }) => [member, forecasts]));
  for (const result of results) {
    if (hash(JSON.stringify(frozenResearchForecasts(result.metrics))) !== hash(JSON.stringify(frozenByCandidate.get(result.id)))) {
      throw new Error("The opened outcomes changed frozen forecast paths or portfolio selections.");
    }
  }
  const output = resolve(store, "validation", `${name}.json`);
  writeJson(output, {
    schemaVersion: 2, role: "sealed-validation", reservation: name, bundle: id, manifest: bundle,
    qualificationSha256: qualificationHash, forecastSha256, openedAt: set.spentAt, panel: sealed.info, excludedBeforeOpen, results,
  });
  console.log(`Scored ${results.length} registered candidates using the retired reservation ${name}. ${results.filter(({ decision }) =>
    decision.passed).length} passed independent validation. ${output}`);
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" }, store: { type: "string" }, source: { type: "string" },
      baseline: { type: "string" }, panel: { type: "string" }, change: { type: "string" },
      metric: { type: "string" }, sha256: { type: "string" }, from: { type: "string" },
      through: { type: "string" }, reservation: { type: "string" }, plan: { type: "string" }, inventory: { type: "string" },
    },
  });
  const [command, name] = positionals;
  if (values.help || !command) {
    console.log(usage);
    return;
  }
  const options: Record<string, string[]> = {
    pin: ["source"], run: ["baseline", "panel", "change", "metric", "source"], batch: ["baseline", "plan", "metric"],
    reserve: ["sha256", "from", "through", "inventory"], register: ["reservation", "baseline", "plan"],
    qualify: ["panel"], validate: ["reservation", "panel"],
  };
  if (!Object.hasOwn(options, command) || positionals.length !== 2 ||
      Object.keys(values).some((key) => key !== "store" && !options[command].includes(key))) throw new Error(usage);
  const id = identifier(name, "name");
  const source = values.source ? resolve(values.source) : resolve(repo, "src");
  const store = values.store ? resolve(values.store) : resolve(repo, ".valuation-backtest");
  const ledgerPath = resolve(store, "ledger.json");
  const lock = resolve(store, ".lock");
  mkdirSync(store, { recursive: true });
  try {
    mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Ledger is locked at ${lock}. Remove the empty lock directory if its process has exited.`);
    }
    throw error;
  }

  try {
    const ledger: Ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, "utf8")) :
      { baselines: {}, trials: {}, reservations: {} };
    // Include the preserved research inventory even when a fresh experiment uses a custom store.
    for (const [name, historical] of Object.entries(history.reservations)) {
      const existing = ledger.reservations[name];
      if (existing && (existing.digest !== historical.digest ||
          existing.from !== historical.from || existing.through !== historical.through)) {
        throw new Error(`Reservation conflicts with the research inventory: ${name}`);
      }
      ledger.reservations[name] = { ...existing, ...historical };
    }
    switch (command) {
      case "pin": {
        if (Object.hasOwn(ledger.baselines, id)) throw new Error(`Baseline is already pinned: ${id}`);
        const model = freezeModel(source, store);
        await loadModel(model, store);
        ledger.baselines[id] = model;
        writeJson(ledgerPath, ledger);
        console.log(`Pinned ${id} (${model.digest})`);
        break;
      }
      case "run": {
        if (Object.hasOwn(ledger.trials, id)) throw new Error(`Trial already exists: ${id}`);
        const { baseline, primaryMetric } = trialInputs(ledger, values.baseline, values.metric);
        const change = requireValue(values.change, "--change");
        const loaded = loadDevelopmentPanel(values.panel, store, ledger);
        const trial = developmentTrial(ledger, baseline, freezeModel(source, store), change, primaryMetric, loaded.info);
        ledger.trials[id] = trial;
        writeJson(ledgerPath, ledger);
        await score(store, id, trial, loaded);
        break;
      }
      case "batch": {
        const { baseline, primaryMetric } = trialInputs(ledger, values.baseline, values.metric);
        await runBatch(id, values.plan, store, ledgerPath, ledger, baseline, primaryMetric);
        break;
      }
      case "reserve": {
        if (Object.hasOwn(ledger.reservations, id)) throw new Error(`Reservation already exists: ${id}`);
        const digest = requireValue(values.sha256, "--sha256").toLowerCase();
        const { from, through } = values;
        if (!/^[a-f0-9]{64}$/.test(digest) || !isDate(from) || !isDate(through) || from >= through) {
          throw new Error("Provide a SHA-256 hash and a valid formation-to-outcome date range.");
        }
        const set: Reservation = { digest, from, through };
        if (Object.values(ledger.reservations).some((other) => other.digest === digest)) {
          throw new Error("This outcome digest is already reserved or used.");
        }
        if (Object.hasOwn(history.recordedDevelopmentPanels, digest) || Object.hasOwn(history.consumedOutcomePanels, digest) ||
          Object.values(ledger.trials).some((trial) => trial.development.digest === digest) ||
          Object.entries(ledger.bundles ?? {}).some(([bundle, record]) => ledger.qualifications?.[bundle] && record.developmentDigest === digest)) {
          throw new Error("This outcome digest was already used in research.");
        }
        if ([...history.development, ...Object.values(ledger.reservations), ...Object.values(ledger.qualifications ?? {}),
          ...Object.values(ledger.trials).map((trial) => trial.development)]
          .some((prior) => overlapping(prior, set))) throw new Error("Validation dates overlap previously explored or reserved dates.");
        if (values.inventory) set.inventory = reserveInventory(values.inventory, store, set);
        ledger.reservations[id] = set;
        writeJson(ledgerPath, ledger);
        console.log(`Reserved ${id} from ${from} through ${through}.`);
        break;
      }
      case "register": {
        const name = identifier(values.reservation, "--reservation");
        if (Object.hasOwn(history.reservations, name)) throw new Error("Use the preserved historical reservation record.");
        const set = ledger.reservations[name];
        if (!set?.inventory || set.claimedBy || set.status === "claimed-unresolved" || set.status === "spent" || set.registeredBundle) {
          throw new Error("Use an outcome-blind registered reservation with no prior claim or bundle.");
        }
        ledger.bundles ??= {};
        if (Object.hasOwn(ledger.bundles, id)) throw new Error(`Bundle already exists: ${id}`);
        const { baseline } = trialInputs(ledger, values.baseline, undefined);
        const plan = readBundlePlan(values.plan, store);
        if (Object.values(ledger.reservations).some((reservation) => reservation.digest === plan.developmentDigest &&
          reservation.status !== "spent")) throw new Error("Development hash matches an active holdout.");
        await Promise.all(plan.candidates.map(({ model }) => loadModel(model, store)));
        ledger.bundles[id] = {
          baseline, reservation: name, ...plan, runtime: process.version, scorerDigest: scorerDigest(),
          historyDigest: hash(historyBytes), registeredAt: new Date().toISOString(),
        };
        set.registeredBundle = id;
        writeJson(ledgerPath, ledger);
        console.log(`Preregistered ${id} with ${plan.candidates.length} candidate decisions.`);
        break;
      }
      case "qualify": {
        await qualifyBundle(store, ledger, ledgerPath, id, values.panel);
        break;
      }
      case "validate": {
        if (!ledger.bundles || !Object.hasOwn(ledger.bundles, id)) {
          throw new Error("This command requires a preregistered bundle. Legacy reports are development evidence.");
        }
        await validateBundle(store, ledger, ledgerPath, id, identifier(values.reservation, "--reservation"), values.panel);
        break;
      }
    }
  } finally {
    rmdirSync(lock);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
