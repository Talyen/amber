import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { CorporateAction } from "./valuation-research-wealth.ts";

type Archive = { objectSha256: string; rawSha256: string };
type Decision = {
  securityId: string; issuerId: string | null; route: string | null; lens: string | null;
  decisionPrice: number | null; reason: string | null; forecast: object | null; assumptions?: object;
};
type Outcome = {
  securityId: string; issuerId: string | null; route: string | null; lens: string | null;
  reason: string | null; executionClose: number | null; terminalClassCorroborated: boolean;
  fromDecision: { status: string }; fromExecution: { status: string };
};
type Evidence = {
  securityId: string; documentedBounds?: { lowerNetGrowth: number; upperNetGrowth: number; source: string };
  fromExecution?: { actions: CorporateAction[] };
};
type RosterRow = { securityId: string; disposition: string };
type Holding = { decision: Decision; outcome: Outcome; evidence: Evidence; equity: boolean; eligible: boolean };

const hash = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const parse = <T>(body: Buffer) => JSON.parse(body.toString("utf8")) as T;

function verified(path: string, expected: string) {
  const body = readFileSync(path);
  if (hash(body) !== expected) throw new Error(`Digest mismatch for ${path}`);
  return body;
}

function objectBody(store: string, ref: Archive) {
  if (![ref.objectSha256, ref.rawSha256].every((digest) => /^[a-f0-9]{64}$/.test(digest))) {
    throw new Error("Invalid archived evidence digest");
  }
  const body = gunzipSync(verified(join(store, ref.objectSha256), ref.objectSha256));
  if (hash(body) !== ref.rawSha256) throw new Error("Archived outcome body digest changed");
  return body;
}

function index<T extends { securityId: string }>(rows: T[]) {
  const mapped = new Map(rows.map((row) => [row.securityId, row]));
  if (mapped.size !== rows.length) throw new Error("Duplicate security in frozen pilot coverage input");
  return mapped;
}

function count(holdings: Holding[]) {
  const issuers = new Set(holdings.map(({ decision }) => decision.issuerId).filter((issuer) => issuer !== null));
  return { securities: holdings.length, knownDistinctIssuers: issuers.size,
    withoutVerifiedIssuer: holdings.filter(({ decision }) => decision.issuerId === null).length };
}

function bounded({ outcome, evidence }: Holding) {
  const limits = evidence.documentedBounds;
  return outcome.fromExecution.status === "unresolved" && limits !== undefined && Boolean(limits.source) &&
    Number.isFinite(limits.lowerNetGrowth) && Number.isFinite(limits.upperNetGrowth) && limits.lowerNetGrowth >= 0 &&
    limits.upperNetGrowth >= limits.lowerNetGrowth;
}

function formationFunnel(holdings: Holding[]) {
  const routed = holdings.filter(({ decision }) => decision.route !== null);
  const quoted = routed.filter(({ decision }) => decision.decisionPrice !== null);
  const admitted = quoted.filter(({ decision }) => decision.assumptions !== undefined);
  const forecasted = admitted.filter(({ decision }) => decision.forecast !== null);
  const executed = forecasted.filter(({ outcome }) => outcome.executionClose !== null);
  return {
    verifiedRoute: count(routed), withDecisionClose: count(quoted), formationInputsAccepted: count(admitted),
    forecast: count(forecasted), withExecutionClose: count(executed),
    observedExecutionWealth: count(executed.filter(({ outcome }) => outcome.fromExecution.status === "observed")),
  };
}

function summarize(holdings: Holding[]) {
  const equities = holdings.filter((h) => h.equity);
  const eligible = holdings.filter((h) => h.eligible);
  return {
    roster: count(holdings), equityCandidates: count(equities), equityFunnel: formationFunnel(equities),
    eligibleFunnel: { rankingEligible: count(eligible), ...formationFunnel(eligible) },
    eligibleWealth: { observed: count(eligible.filter(({ outcome }) => outcome.fromExecution.status === "observed")),
      verifiedUnfilled: count(eligible.filter(({ outcome }) => outcome.fromExecution.status === "unfilled")),
      bounded: count(eligible.filter(bounded)),
      unbounded: count(eligible.filter((h) => h.outcome.fromExecution.status === "unresolved" && !bounded(h))) },
    allExecutionCloses: count(holdings.filter(({ outcome }) => outcome.executionClose !== null)),
    allObservedDecisionWealth: count(holdings.filter(({ outcome }) => outcome.fromDecision.status === "observed")),
    allObservedExecutionWealth: count(holdings.filter(({ outcome }) => outcome.fromExecution.status === "observed")),
  };
}

function exitReason({ outcome, evidence }: Holding) {
  if (outcome.fromExecution.status !== "observed") return outcome.reason ?? outcome.fromExecution.status;
  const actions = evidence.fromExecution?.actions ?? [];
  const exit = actions.find((action) => action.securityId === outcome.securityId && action.type === "exit");
  if (exit?.type === "exit") {
    if (exit.closedWithoutRecovery) return "canceled-without-recovery";
    if (exit.cash && exit.successor) return "cash-and-successor-at-exit";
    if (exit.cash) return "cash-at-exit";
    return "successor-at-exit";
  }
  if (actions.some(({ type }) => type === "distribution")) return "continuing-with-security-distribution";
  return "continuing-through-horizon";
}

function groups(holdings: Holding[], key: (holding: Holding) => string) {
  return Object.fromEntries([...Map.groupBy(holdings, key)].sort(([left], [right]) => left.localeCompare(right))
    .map(([name, rows]) => [name, summarize(rows)]));
}

function report(directory: string, objectStore: string, wealthReceipt: string) {
  const manifestBytes = readFileSync(join(directory, "decision-v2/manifest.json"));
  const manifest = parse<{ schemaVersion: number; originalHoldings: number; registrationSha256: string;
    artifacts: Record<string, string> }>(manifestBytes);
  const receiptBytes = readFileSync(wealthReceipt);
  const receipt = parse<{ decisionManifestSha256: string; archives: { evidence: Archive; score: Archive } }>(receiptBytes);
  const manifestDigest = hash(manifestBytes);
  if (manifest.schemaVersion !== 2 || manifestDigest !== receipt.decisionManifestSha256) {
    throw new Error("Coverage receipt belongs to another formation freeze");
  }
  const registration = parse<{ decisionAt: string; scheduledEntryAt: string; forecastExitAt: string; portfolioExitAt: string;
    roster: { path: string; sha256: string }; fund: { ticker: string; sizeBucket: string } }>(
    verified(join(directory, "registration.json"), manifest.registrationSha256));
  const roster = parse<{ rows: RosterRow[] }>(verified(join(directory, registration.roster.path), registration.roster.sha256));
  const decisions = verified(join(directory, "decision-v2/decisions.jsonl"), manifest.artifacts["decisions.jsonl"])
    .toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Decision);
  const portfolios = parse<{ "eligible-equal-weight": { eligible: string[] } }>(
    verified(join(directory, "decision-v2/portfolios.json"), manifest.artifacts["portfolios.json"]));
  const score = parse<{ decisionManifestSha256: string; outcomeSha256: string; rows: Outcome[] }>(objectBody(objectStore, receipt.archives.score));
  const original = parse<{ decisionManifestSha256: string; rows: Evidence[] }>(objectBody(objectStore, receipt.archives.evidence));
  if (score.decisionManifestSha256 !== manifestDigest || original.decisionManifestSha256 !== manifestDigest ||
      score.outcomeSha256 !== receipt.archives.evidence.rawSha256) throw new Error("Scored wealth does not bind to the archived outcome input");
  const expected = manifest.originalHoldings;
  const rosterById = index(roster.rows), scoresById = index(score.rows), evidenceById = index(original.rows);
  if ([index(decisions).size, rosterById.size, scoresById.size, evidenceById.size].some((size) => size !== expected)) {
    throw new Error("Coverage sources differ from the frozen roster denominator");
  }
  const eligible = new Set(portfolios["eligible-equal-weight"].eligible);
  const holdings = decisions.map((decision) => {
    const row = rosterById.get(decision.securityId), outcome = scoresById.get(decision.securityId), evidence = evidenceById.get(decision.securityId);
    if (!row || !outcome || !evidence || decision.issuerId !== outcome.issuerId || decision.route !== outcome.route || decision.lens !== outcome.lens) {
      throw new Error(`The archived pilot rows do not reconcile for ${decision.securityId}`);
    }
    return { decision, outcome, evidence, equity: row.disposition === "candidate-equity", eligible: eligible.has(decision.securityId) };
  });
  if (holdings.filter((h) => h.equity && h.eligible).length !== eligible.size || eligible.size !== portfolios["eligible-equal-weight"].eligible.length) {
    throw new Error("Duplicate, foreign, or non-equity member of the frozen eligible control");
  }
  return { schemaVersion: 1, decisionManifestSha256: manifestDigest, wealthReceiptSha256: hash(receiptBytes),
    codeSha256: hash(readFileSync(new URL(import.meta.url))),
    formation: { fund: registration.fund.ticker, sizeBucket: registration.fund.sizeBucket, decisionAt: registration.decisionAt,
      scheduledEntryAt: registration.scheduledEntryAt, forecastExitAt: registration.forecastExitAt, portfolioExitAt: registration.portfolioExitAt },
    totals: summarize(holdings),
    byRouteAndLens: groups(holdings, ({ decision }) => `${decision.route ?? "unresolved"}/${decision.lens ?? "unassigned"}`),
    byFormationDisposition: groups(holdings, ({ decision }) => decision.reason ?? "valued"),
    byExitReason: groups(holdings, exitReason),
  };
}

const [pilot, objects, receipt, output] = process.argv.slice(2);
if (!pilot || !objects || !receipt || !output) throw new Error("Provide the pilot directory, object store, wealth receipt and a new output path.");
writeFileSync(output, JSON.stringify(report(pilot, objects, receipt), null, 2) + "\n", { flag: "wx" });
