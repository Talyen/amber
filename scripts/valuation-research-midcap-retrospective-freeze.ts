import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { captureEngine } from "./valuation-research-engine-archive.ts";
import { deriveFundamentalForecasts } from "./valuation-research-fundamentals.ts";
import { readSecSubmissions } from "./valuation-research-sec.ts";
import type { AnnualFinancials, ScenarioAssumptions } from "../src/lib/finance.ts";
import type { ValuationBusinessFacts } from "../src/lib/valuation-business.ts";

type Formation = {
  decision: { date: string; closeAt: string }; sourceSha256: { roster: string; compact: string; plan: string };
  engine: { sha256: string }; cohortDisposition: string;
  candidates: {
    securityId: string; issuerId: string; ticker: string; filing: string; exactPeriodEnd: string;
    snapshot: { sic: number; price: number; businessFacts: ValuationBusinessFacts; annuals: AnnualFinancials[] };
    assumptions: ScenarioAssumptions; normalized: { normalizedCashPerShare: number }; lens: string;
    projection: { annualForecasts: { year: number; recurringCashFlow: number; afterTaxInterest: number | null;
      dilutedShares: number; revenueBase: number }[] };
  }[];
  dispositions: { securityId: string; reason: string }[];
};

const [inputs, previewPath, output, registeredAt, mode] = process.argv.slice(2);
if (!inputs || !previewPath || !output || !registeredAt || !Number.isFinite(Date.parse(registeredAt)) ||
    mode && mode !== "--small-cap") {
  throw new Error("Supply private evidence, its formation preview, a new destination, and the actual registration timestamp.");
}
const smallCap = mode === "--small-cap";
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const previewBytes = readFileSync(previewPath);
const preview = JSON.parse(previewBytes.toString("utf8")) as Formation;
const rosterBytes = readFileSync(join(inputs, smallCap ? "formation-ledger.json" : "roster.json"));
const roster = JSON.parse(rosterBytes.toString("utf8")) as {
  securityId: string; ticker: string | null; disposition: string; filing: { issuerId: string } | null;
}[];
const compactBytes = readFileSync(join(inputs, "compact-sources.json"));
const compact = JSON.parse(compactBytes.toString("utf8")) as { archives: { quarter: string; subsetSha256: string }[] };
assert.equal(hash(rosterBytes), preview.sourceSha256.roster);
assert.equal(hash(compactBytes), preview.sourceSha256.compact);
assert.equal(preview.cohortDisposition, "formation-inputs-available");
assert.ok(preview.candidates.length >= 30);
assert.equal(new Set(preview.candidates.map(({ issuerId }) => issuerId)).size, preview.candidates.length);
assert.ok(Date.parse(registeredAt) > Date.parse(preview.decision.closeAt));
const engine = captureEngine("src", ["lib/finance.ts"]);
assert.equal(hash(engine.bytes), preview.engine.sha256);

const files = compact.archives.map(({ quarter, subsetSha256 }) => {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  const file = join(inputs, "compact", quarter + ".zip");
  assert.equal(hash(readFileSync(file)), subsetSha256);
  return file;
});
const headers = await readSecSubmissions(files, preview.decision, true);
const candidates = new Map(preview.candidates.map((row) => [row.securityId, row]));
const disposition = new Map(preview.dispositions.map(({ securityId, reason }) => [securityId, reason]));
const evidence = preview.candidates.map((row) => {
  const header = headers.get(row.filing);
  assert.ok(header && header.cik === row.issuerId);
  return { securityId: row.securityId, latest: { ...header, archive: basename(header.archive), periodEnd: row.exactPeriodEnd },
    annuals: row.snapshot.annuals, businessFacts: row.snapshot.businessFacts };
});
const decisions = roster.map((holding) => {
  const row = candidates.get(holding.securityId);
  const base = { securityId: holding.securityId, issuerId: holding.filing?.issuerId ?? null, ticker: holding.ticker };
  if (!row) return { ...base, decisionPrice: null, datedSic: null, route: null, lens: null, normalizedCashYield: null,
    reason: disposition.get(holding.securityId) ??
      (smallCap && holding.disposition === "candidate" ? "price-or-history-screen" : holding.disposition), forecast: null };
  assert.equal(row.issuerId, base.issuerId);
  const terminal = row.projection.annualForecasts.find(({ year }) => year === 5);
  assert.ok(terminal && terminal.afterTaxInterest !== null && terminal.dilutedShares > 0);
  return { ...base, decisionPrice: row.snapshot.price, datedSic: row.snapshot.sic, route: "operating", lens: row.lens,
    reason: null, assumptions: row.assumptions, normalizedCashYield: row.normalized,
    forecast: { year5Revenue: terminal.revenueBase,
      year5OperatingCashFlowPerShare: (terminal.recurringCashFlow - terminal.afterTaxInterest) / terminal.dilutedShares } };
});
const lines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const decisionLines = lines(decisions);
const evidenceLines = lines(evidence);
const formatPolicy = json({ schemaVersion: 2, formationLedgerSha256: hash(decisionLines), horizonsYears: [1, 3, 5] });
const manifest = json({ schemaVersion: 2, decisionAt: preview.decision.closeAt,
  evidenceSha256: hash(evidenceLines), artifacts: { "decisions.jsonl": hash(decisionLines) } });
mkdirSync(dirname(output), { recursive: true });
mkdirSync(output);
const save = (name: string, bytes: string | Buffer) => writeFileSync(join(output, name), bytes, { flag: "wx" });
save("decisions.jsonl", decisionLines);
save("evidence.jsonl", evidenceLines);
save("manifest.json", manifest);
save("format-policy.json", formatPolicy);
save("engine.json.gz", engine.bytes);
const modeled = deriveFundamentalForecasts(output, join(output, "evidence.jsonl"), join(output, "format-policy.json"));
assert.equal(modeled.rows.filter(({ anchor }) => anchor).length, preview.candidates.length);
const forecasts = json({ ...modeled, createdAt: new Date(registeredAt).toISOString(),
  rows: modeled.rows.map(({ paths, ...row }) => ({ ...row, paths: paths.filter(({ horizon }) => horizon === 3) })) });
save("fundamental-forecasts.json", forecasts);
const receipt = {
  schemaVersion: 1, registeredAt: new Date(registeredAt).toISOString(), outcomeAvailabilityThrough: "2026-11-30",
  researchScope: smallCap ? "One retrospective small-cap formation in a previously studied era" :
    "One retrospective mid-cap formation in a previously studied era",
  scopeGate: "Report descriptive results and any shortfall from 30 matched issuers. No promotion decision is authorized by this cohort.",
  decisionDate: preview.decision.date, horizon: 3, primaryTarget: "cash-flow-per-share",
  controls: ["persistence", "normalized-fundamental"],
  rosterRows: decisions.length, registeredIssuers: preview.candidates.length,
  priceBridgeSha256: hash(readFileSync(join(inputs, smallCap ? "formation-feasibility.json" : "price-bridge.json"))), previewSha256: hash(previewBytes),
  formationLedgerSha256: hash(decisionLines), forecastSha256: hash(forecasts), engineSha256: hash(engine.bytes),
};
save("registration.json", json(receipt));
console.log(json(receipt).trimEnd());
