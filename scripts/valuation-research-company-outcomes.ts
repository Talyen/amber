import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import assert from "node:assert/strict";
import { openCompanyConfirmation } from "./valuation-research-company-confirmation.ts";
import { buildCompanyRankingReadouts } from "./valuation-research-company-ranking-readout.ts";
import { captureTerminalFunds } from "./valuation-research-company-terminal-funds.ts";
import { outcomeCohorts, outcomeRehearsals, outcomeResearchFile as researchFile,
  outcomeScope } from "./valuation-research-company-outcome-cohorts.ts";
import { loadHostedSource, restoreHostedSourceFiles } from "./valuation-research-hosted-source.ts";
import { custody } from "./valuation-research-seven-year-readiness.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

type ObjectReceipt = { objects: Record<string, string> };
type EarningsRegistration = { cohorts: Record<string, { epsReceipt: string; epsObject: string }> };
const root = fileURLToPath(new URL("../", import.meta.url));
const research = join(root, "research", "valuation");
const python = process.env.VALUATION_PYTHON ?? "python3";
const exec = promisify(execFile);
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { market: { type: "string" }, "capture-funds": { type: "string" }, "capture-market": { type: "string" },
    "capture-earnings": { type: "string" }, "ranking-readout": { type: "boolean" },
    rehearsal: { type: "boolean" }, "recovered-health": { type: "boolean" },
    "forecast-inventory": { type: "boolean" }, "confirmation-inventory": { type: "boolean" }, "open-confirmation": { type: "boolean" } },
});
const [cohort] = positionals;
if (positionals.length !== 1 || !outcomeCohorts.includes(cohort)) {
  throw new Error(`Usage: valuation:company-outcomes <${outcomeCohorts.join("|")}> [--capture-market <directory> | --capture-funds <directory> | --capture-earnings <directory> | --market <directory>] [--rehearsal]`);
}
const captureActions = [values["capture-market"], values["capture-funds"], values["capture-earnings"]];
const captureDirectory = captureActions.find(value => value !== undefined);
if (values["forecast-inventory"] || values["confirmation-inventory"]) {
  assert.ok(!(values["forecast-inventory"] && values["confirmation-inventory"]) &&
    !(captureDirectory || values.market || values.rehearsal || values["recovered-health"] || values["open-confirmation"]),
  "Select one outcome inventory operation.");
}
if ([...captureActions, values.market, values["open-confirmation"]].filter(Boolean).length > 1) {
  throw new Error("Select one collection or scoring action.");
}
if (values.rehearsal && (!outcomeRehearsals[cohort] || !(captureDirectory || values.market))) {
  throw new Error("Supply a cohort with a registered rehearsal and a collection or scoring directory.");
}
if (values["ranking-readout"] && (!values.rehearsal || !values.market || !values["recovered-health"])) {
  throw new Error("Use --ranking-readout only with a registered market rehearsal and --recovered-health.");
}
if (values["recovered-health"] && (!values.rehearsal || !values.market)) {
  throw new Error("--recovered-health selects the wider comparison in a registered scoring rehearsal.");
}

function read<T>(name: string): T {
  return JSON.parse(readFileSync(researchFile(name), "utf8")) as T;
}

function objectDigest(receipt: string, key: string) {
  const digest = read<ObjectReceipt>(receipt).objects[key];
  if (!digest) throw new Error(`The archive receipt ${receipt} has no ${key}.`);
  return digest;
}

function marketCaptureDigests() {
  const priorMarket = cohort === "march-2020" || cohort === "june-2021"
    ? read<{ historicalFiveYearRehearsal: ObjectReceipt }>("broad-march-2020-freeze").historicalFiveYearRehearsal.objects["markets.tar.gz"]
    : objectDigest(cohort === "january-2020" ? "broad-january-2020-five-year-rehearsal" : "broad-december-2021-rehearsal",
      cohort === "january-2020" ? "price-packet.tar.gz" : "market.tar.gz");
  const inputs: Record<string, string> = { "prior-market.tar.gz": priorMarket };
  if (formationRegistration.priorIdentity) inputs["identity-forecast.json"] = formationRegistration.priorIdentity.sha256;
  if (formationRegistration.formationActionSplits?.length) {
    inputs["formation-actions.tar.gz"] = objectDigest(freeze, "formation-actions.tar.gz");
  }
  return inputs;
}

const freeze = `broad-${cohort}-freeze`;
const historicalActionsSha256 = read<{ actionHistorySha256: string }>("broad-five-year-registration").actionHistorySha256;
const { identity, outcome, closeAt, registration: formationRegistration, registrationFile,
  rehearsalFile } = outcomeScope(cohort, values.rehearsal ?? false);
const { formation, horizon, formationRegistrationSha256: registrationSha256 } = identity;
const authoritativeStore = process.env.AMBER_RESEARCH_AUTHORITATIVE_STORE;
let confirmationOpeningSha256: string | undefined;
if (values.market || captureDirectory || values["open-confirmation"]) {
  if (Date.now() <= Date.parse(closeAt)) throw new Error(`The registered outcome close is ${closeAt}.`);
  if (!authoritativeStore) throw new Error("Set AMBER_RESEARCH_AUTHORITATIVE_STORE to the authorized ledger directory.");
  const ledger = JSON.parse(readFileSync(resolve(authoritativeStore, "ledger.json"), "utf8"));
  const history = JSON.parse(readFileSync(join(research, "history.json"), "utf8"));
  assert.deepEqual(custody(history, ledger, { from: formation, through: outcome.close }), []);
  if (!rehearsalFile) {
    confirmationOpeningSha256 = openCompanyConfirmation(authoritativeStore, cohort, checkedConfirmationInputs());
  }
}

if (values["confirmation-inventory"]) {
  console.log(JSON.stringify(confirmationInventory()));
} else if (values["open-confirmation"]) {
  console.log(JSON.stringify({ cohort, confirmationOpeningSha256 }));
} else if (captureDirectory && authoritativeStore) {
  const ledgerPath = resolve(authoritativeStore, "ledger.json");
  const directory = resolve(captureDirectory);
  if (values["capture-earnings"]) {
    process.stdout.write(await captureEarnings(directory, ledgerPath));
  } else if (values["capture-market"]) {
    mkdirSync(directory, { recursive: true });
    const results = await Promise.allSettled([
      captureTerminalFunds(directory, formation, registrationSha256, outcome, closeAt), capturePrices(directory, ledgerPath),
    ]);
    const [funds, market] = results.map(result => result.status === "fulfilled" ? result.value : { error: String(result.reason) });
    if (results.some(result => result.status === "rejected")) process.exitCode = 1;
    process.stdout.write(JSON.stringify({ funds, market }, null, 2) + "\n");
  } else {
    const packet = await captureTerminalFunds(directory, formation, registrationSha256, outcome, closeAt);
    process.stdout.write(JSON.stringify(packet, null, 2) + "\n");
  }
} else {
  await runOutcomeScorer();
}

async function captureEarnings(directory: string, ledger: string) {
  const work = mkdtempSync(join(tmpdir(), "amber-outcome-earnings-"));
  try {
    const forecast = join(work, "forecast.json");
    writeFileSync(forecast, await loadHostedSource(objectDigest(freeze, "forecast.json")));
    const args = ["-B", join(root, "scripts", "valuation-research-company-earnings.py"), "capture",
      directory, forecast, registrationFile, researchFile(freeze), ledger, String(horizon)];
    if (rehearsalFile) args.push("--rehearsal", rehearsalFile);
    const { stdout } = await exec(python, args, { cwd: root });
    return stdout;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function capturePrices(directory: string, ledger: string) {
  const work = mkdtempSync(join(tmpdir(), "amber-outcome-market-"));
  try {
    const forecast = join(work, "forecast.json");
    const priorMarket = join(work, "prior-market.tar.gz");
    const identity = join(work, "identity-forecast.json");
    const actionSources = join(work, "formation-actions.tar.gz");
    const objects = Object.entries({ "forecast.json": objectDigest(freeze, "forecast.json"), ...marketCaptureDigests() })
      .map(([file, digest]) => ({ path: join(work, file), digest }));
    await restoreHostedSourceFiles(objects);
    const latest = readdirSync(research).filter(name => /^company-decisions-\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort().at(-1);
    if (!latest) throw new Error("No dated company lookup is available for security identifiers.");
    const args = ["-B", join(root, "scripts", "valuation-research-company-outcome-market.py"), String(horizon), directory, forecast,
      registrationFile, researchFile(freeze), ledger, priorMarket, join(research, latest)];
    if (formationRegistration.priorIdentity) args.push("--identity-source", identity);
    if (formationRegistration.formationActionSplits?.length) args.push("--formation-action-sources", actionSources);
    if (rehearsalFile) args.push("--rehearsal", rehearsalFile);
    const { stdout } = await exec(python, args, { cwd: root, maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(stdout) as object;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function forecastDigests(includeEarnings: boolean, includeFinancials: boolean) {
  const trialDigests: Record<string, string> = {};
  if (includeEarnings) {
    const inputs = read<EarningsRegistration>("company-earnings-registration");
    const methods = inputs.cohorts[formation] ??
      read<EarningsRegistration>(`company-earnings-${formation}-registration`).cohorts[formation];
    trialDigests["earnings-forecasts.json"] = objectDigest(methods.epsReceipt, methods.epsObject);
    if (includeFinancials) trialDigests["financials.json"] = objectDigest(freeze, "financials.json");
  }
  if (!rehearsalFile) {
    trialDigests["growth-scenarios.json"] = objectDigest("growth-scenarios-receipt", "forecasts.json");
    trialDigests["incremental-margin.json"] = objectDigest("incremental-margin-receipt", "forecasts.json");
    const standaloneStyles = cohort === "december-2023" || cohort === "june-2022";
    trialDigests["forward-styles.json"] = objectDigest(standaloneStyles ? freeze : "forward-style-receipt", "forward-styles.json");
    if (!standaloneStyles) {
      trialDigests["reinvestment-forecasts.json"] = objectDigest("reinvestment-forecast-receipt", "reinvestment-forecasts.json");
    }
  }
  const includeRecoveredBalance = !rehearsalFile || values["recovered-health"];
  if (includeRecoveredBalance) {
    trialDigests["recovered-balance.json"] = read<{ forecastSha256: string }>("recover-balance-forward-registration").forecastSha256;
  }
  if (cohort === "december-2021" || cohort === "march-2020") {
    trialDigests["durable-earnings.json"] = objectDigest("durable-earnings-freeze", "forecast.json");
    trialDigests["multiple-convergence.json"] = objectDigest("multiple-convergence-freeze", "report.json");
  }
  if (!rehearsalFile && (cohort === "january-2020" || cohort === "june-2021")) {
    trialDigests["durable-earnings-transfer.json"] = objectDigest("broad-earnings-errors-receipt", "earnings-forecasts.json");
  }
  if (cohort === "december-2021") {
    trialDigests["combination.json"] = objectDigest("combination-receipt", "report.json");
    trialDigests["capped-blend.json"] = objectDigest("capped-transfer-receipt", "report.json");
    trialDigests["stress-forecasts.json"] = objectDigest("shortlist-stress-receipt", "stress-forecasts.json");
    trialDigests["range-dispersion.json"] = objectDigest("range-dispersion-receipt", "range-dispersion.json");
  }
  return trialDigests;
}

function confirmationInventory() {
  const names = ["forward-decision-registration", "broad-five-year-registration",
    "december-2021-forward-review-registration", "forward-style-registration",
    "recover-balance-forward-registration", "growth-scenarios-registration", "incremental-margin-registration",
    "forward-ranking-concordance-registration", "company-industry-errors-registration", "largest-company-registration",
    "company-earnings-registration", "shortlist-gain-readout-registration", "forward-called-target-accuracy-registration",
    "forward-company-breadth-registration"];
  const registrations = Object.fromEntries(names.map(name => [name, sha256(readFileSync(researchFile(name)))]));
  return { identity, closeAt, inputs: {
    ...registrations, ...forecastDigests(true, true), ...marketCaptureDigests(),
    "forecast.json": objectDigest(freeze, "forecast.json"), "historical-actions.json.gz": historicalActionsSha256,
  } };
}

function checkedConfirmationInputs() {
  const registration = readFileSync(researchFile("company-confirmation-registration"));
  const registered = JSON.parse(registration.toString("utf8")) as {
    registeredAt: string; cohorts: Record<string, ReturnType<typeof confirmationInventory>>;
  };
  assert.ok(Date.parse(registered.registeredAt) < Date.parse(closeAt), "The confirmation was registered after its close.");
  const inventory = confirmationInventory();
  assert.deepEqual(inventory, registered.cohorts[cohort], "The outcome inputs differ from the pre-close confirmation registration.");
  return { ...inventory.inputs, "company-confirmation-registration": sha256(registration) };
}

async function runOutcomeScorer() {
  const includeEarnings = !values.market || existsSync(join(resolve(values.market), "earnings-sources.json"));
  const trialDigests = forecastDigests(includeEarnings, Boolean(values.market));
  const includeRecoveredBalance = !rehearsalFile || values["recovered-health"];
  const captureInputs = values.market ? {} : marketCaptureDigests();
  const mainForecast = objectDigest(freeze, "forecast.json");
  if (values["forecast-inventory"]) {
    console.log(JSON.stringify([...new Set([mainForecast, historicalActionsSha256, ...Object.values(trialDigests),
      ...Object.values(captureInputs)])].sort()));
    return;
  }

  if (!values.market) checkedConfirmationInputs();
  const work = mkdtempSync(join(tmpdir(), "amber-company-outcomes-"));
  try {
    const trials = join(work, "trials");
    mkdirSync(trials);
    const forecast = join(work, "forecast.json");
    const actions = join(work, "historical-actions.json.gz");
    const objects = [
      { path: forecast, digest: mainForecast },
      { path: actions, digest: historicalActionsSha256 },
      ...Object.entries(trialDigests).map(([file, digest]) => ({ path: join(trials, file), digest })),
      ...Object.entries(captureInputs).map(([file, digest]) => ({ path: join(work, file), digest })),
    ];
    await restoreHostedSourceFiles(objects);

    const args = [
      "-B", join(root, "scripts", "valuation-research-broad-december-2021-score.py"), String(horizon), forecast, actions,
    ];
    if (values.market && authoritativeStore) {
      args.push(resolve(values.market), "--ledger", resolve(authoritativeStore, "ledger.json"));
    } else {
      args.push("--preflight");
    }
    args.push("--registration", registrationFile, "--freeze-receipt", researchFile(freeze));
    if (rehearsalFile) args.push("--rehearsal", rehearsalFile);
    else args.push("--all-frozen", trials, "--forward-styles", join(trials, "forward-styles.json"));
    if (includeEarnings) args.push("--earnings-inputs", trials);
    if (includeRecoveredBalance) args.push("--recovered-balance", join(trials, "recovered-balance.json"));
    const rankingInput = !rehearsalFile || values["ranking-readout"] ? join(work, "ranking-input.json") : null;
    if (rankingInput) args.push("--ranking-input", rankingInput);
    const report = execFileSync(python, args, { cwd: root, maxBuffer: 4 * 1024 * 1024 });
    if (values.market && !rankingInput) {
      process.stdout.write(report);
      return;
    }
    const parsed = JSON.parse(report.toString("utf8"));
    const ranking = rankingInput ? buildCompanyRankingReadouts(rankingInput, identity) : {};
    const auditArgs = rankingInput ? ["-B", join(root, "scripts", "valuation-research-called-target-accuracy.py"),
      rankingInput, "--forward-horizon", String(horizon)] : undefined;
    if (auditArgs && rehearsalFile) auditArgs.push("--rehearsal");
    const calledTargetAccuracy = auditArgs ? JSON.parse(execFileSync(python, auditArgs, { cwd: root, encoding: "utf8" })) : undefined;
    process.stdout.write(JSON.stringify({ ...parsed, ...ranking, calledTargetAccuracy, confirmationOpeningSha256, marketCaptureInputs: values.market ? undefined : captureInputs }, null, 2) + "\n");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
