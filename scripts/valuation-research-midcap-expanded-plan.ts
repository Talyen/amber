import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import {
  datedResearchBusinessFacts, readSecFinancialFacts, readSecSubmissions, reconstructSecFinancials, tsv,
} from "./valuation-research-sec.ts";

type PlannedFiling = { accession: string; cik: string; instance: string; periodEnd: string; acceptedAt: string | null };
const [inputs, output, mode] = process.argv.slice(2);
assert.ok(inputs && output && (!mode || mode === "--small-cap"),
  "Supply the expanded private evidence directory, a new plan output path and optional --small-cap.");
const smallCap = mode === "--small-cap";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const read = <T>(name: string) => {
  const bytes = readFileSync(join(inputs, name));
  return { data: JSON.parse(bytes.toString("utf8")) as T, sha256: hash(bytes) };
};
const decision = { date: "2023-09-29", closeAt: "2023-09-29T20:00:00.000Z" };
type Holding = {
  disposition: string; filing: { issuerId: string } | null; priceLead: object | null;
  evidence?: { price: { status: string } } | null;
};
const roster = read<Holding[]>(smallCap ? "formation-ledger.json" : "roster.json");
const bridge = smallCap ? read<{ sourceHashes: { ledger: string }; decision: { date: string } }>("formation-feasibility.json") :
  read<{ expandedRosterSha256: string; decisionDate: string }>("price-bridge.json");
const compact = read<{ cutoff: string; candidateIssuers: number; archives: { quarter: string; subsetSha256: string }[] }>("compact-sources.json");
assert.equal("sourceHashes" in bridge.data ? bridge.data.sourceHashes.ledger : bridge.data.expandedRosterSha256, roster.sha256);
assert.equal("decision" in bridge.data ? bridge.data.decision.date : bridge.data.decisionDate, decision.date);
assert.equal(compact.data.cutoff, decision.date);
const collected = roster.data.filter((row) => row.disposition === "candidate" && row.filing && (smallCap || row.priceLead));
const collectedIssuers = new Set(collected.map(({ filing }) => filing!.issuerId));
const candidates = smallCap ? collected.filter(({ evidence }) => evidence?.price.status === "verified") : collected;
const issuers = new Set(candidates.map(({ filing }) => filing!.issuerId));
assert.equal(collectedIssuers.size, compact.data.candidateIssuers);
if (!smallCap) assert.equal(issuers.size, candidates.length);
assert.deepEqual(compact.data.archives.map(({ quarter }) => quarter), Array.from({ length: 14 }, (_, index) =>
  `${2020 + Math.floor((index + 1) / 4)}q${(index + 1) % 4 + 1}`));
const archives = compact.data.archives.map(({ quarter, subsetSha256 }) => {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  const file = join(inputs, "compact", quarter + ".zip");
  assert.equal(hash(readFileSync(file)), subsetSha256);
  return file;
});
const filings = await readSecSubmissions(archives, decision, true);
assert.ok([...filings.values()].every(({ cik }) => collectedIssuers.has(cik)));
const filingGroups = Map.groupBy(filings.values(), ({ cik }) => cik);
const facts = await readSecFinancialFacts(archives, filings, issuers, "2020-01-01");
const plannedIssuers = new Set<string>();
const requested = new Set<string>();
const tags = new Set(["EntityCommonStockSharesOutstanding"]);
const historyDisposition = new Map<string, number>();
function count(disposition: string) {
  historyDisposition.set(disposition, (historyDisposition.get(disposition) ?? 0) + 1);
}
for (const cik of issuers) {
  const issuerFilings = filingGroups.get(cik) ?? [];
  const issuerFacts = facts.get(cik) ?? [];
  const financials = reconstructSecFinancials(issuerFacts, issuerFilings);
  if (!financials) {
    count("no-reconstructed-financials");
    continue;
  }
  if (financials.annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").length < 3) {
    count("fewer-than-three-complete-annuals");
    continue;
  }
  if (financials.annuals.at(-1)?.periodEndDate !== financials.latest.periodEnd) {
    count("latest-period-not-reconciled");
    continue;
  }
  if (classifyDatedValuationBusiness({ sector: "", sic: financials.latest.sic,
    businessFacts: datedResearchBusinessFacts(financials) }).route !== "operating") {
    count("non-operating-after-balance-review");
    continue;
  }
  count("formation-history-candidate");
  plannedIssuers.add(cik);
  for (const { tag } of issuerFacts) tags.add(tag);
  for (const { evidence } of financials.annuals) {
    for (const { accession } of Object.values(evidence).flat()) requested.add(accession);
  }
  const chosenPeriods = new Set(financials.annuals.map(({ periodEndDate }) => periodEndDate));
  for (const header of issuerFilings) {
    const lag = (Date.parse(financials.latest.periodEnd) - Date.parse(header.periodEnd)) / 86_400_000;
    const priorInterim = financials.latest.fiscalPeriod !== "FY" && header.fiscalPeriod === financials.latest.fiscalPeriod &&
      lag >= 345 && lag <= 385;
    if (chosenPeriods.has(header.periodEnd) || header.accession === financials.latest.accession || priorInterim) {
      requested.add(header.accession);
    }
  }
}

const records = new Map<string, PlannedFiling>();
for (const archive of archives) {
  await tsv(archive, "sub.txt", (row, columns) => {
    const accession = row[columns.adsh];
    const header = filings.get(accession);
    if (!header || !requested.has(accession)) return;
    const instance = row[columns.instance];
    assert.match(instance, /^[a-zA-Z0-9_.-]+\.xml$/, accession);
    records.set(accession, { accession, cik: header.cik, instance, periodEnd: header.periodEnd, acceptedAt: header.acceptedAt ?? null });
  });
}
assert.equal(records.size, requested.size);
const outputPlan = { schemaVersion: 1, decision, issuers: [...plannedIssuers].sort(), tags: [...tags].sort(),
  sourcesSha256: compact.sha256, priceBridgeSha256: bridge.sha256,
  records: [...records.values()].sort((a, b) => a.accession.localeCompare(b.accession)) };
const planBytes = Buffer.from(JSON.stringify(outputPlan, null, 2) + "\n");
writeFileSync(output, planBytes, { flag: "wx" });
const summary = { examined: issuers.size, plannedIssuers: plannedIssuers.size, originalInstances: records.size };
if (smallCap) {
  console.log(JSON.stringify({
    schemaVersion: 1, decision, ...summary, scope: "Price-verified quarterly intake from dated SEC statement archives.",
    datedFilings: filings.size, collectedIssuers: collectedIssuers.size,
    historyDisposition: Object.fromEntries([...historyDisposition].sort(([left], [right]) => left.localeCompare(right))),
    evidence: { compactSha256: compact.sha256, formationReceiptSha256: bridge.sha256,
      originalFilingPlanSha256: hash(planBytes) },
  }, null, 2));
} else {
  console.log(JSON.stringify(summary));
}
