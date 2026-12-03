import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

const [archivePath, option, formationInputPath, ...extra] = process.argv.slice(2);
assert.ok(archivePath && !extra.length && (option === undefined || option === "--formation-inputs" && formationInputPath),
  "Supply the local public-filings archive and optionally --formation-inputs OUTPUT.");
const archive = resolve(archivePath);
const research = "research/valuation";
const standaloneMinimum = 50;
const sizes = { SPY: "large", MDY: "mid", IJR: "small" };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
function read(path, expectedSha256) {
  const bytes = readFileSync(path);
  const hash = sha256(bytes);
  if (expectedSha256) assert.equal(hash, expectedSha256, path);
  return { data: JSON.parse(bytes), hash };
}

function screen(study, fund, frozen, score, scratch) {
  const source = join(study, `${fund}-freeze`);
  const manifest = read(join(source, "manifest.json"), frozen.manifestSha256).data;
  assert.equal(Date.parse(manifest.decisionAt), Date.parse(frozen.decision.closeAt));
  const decisionBytes = readFileSync(join(source, "decisions.jsonl"));
  assert.equal(sha256(decisionBytes), manifest.artifacts["decisions.jsonl"]);
  const decisionRows = decisionBytes.toString().trim().split("\n").map((line) => JSON.parse(line));
  const eligible = new Set(decisionRows.filter(({ route, issuerId, forecast }) => route === "operating" && /^\d{10}$/.test(issuerId) &&
    Number.isFinite(forecast?.fairValueUpsidePct)).map(({ issuerId }) => issuerId));
  const filingArchive = join(study, `${fund}-outcomes`);
  const { data: { sourcePins }, hash: archivedSourceReceiptSha256 } = read(join(filingArchive, "score.json"), score.scoreSha256);

  mkdirSync(join(scratch, "sec"), { recursive: true });
  mkdirSync(join(scratch, "company-facts"));
  symlinkSync(join(source, "decisions.jsonl"), join(scratch, "decisions.jsonl"));
  for (const name of Object.keys(manifest.sources).filter((name) => /^\d{4}q[1-4]\.zip$/.test(name))) {
    symlinkSync(join(study, "inputs", "sec", name), join(scratch, "sec", name));
  }
  const factSources = {};
  for (const issuer of eligible) {
    const name = `CIK${issuer}.json`;
    const endpoint = `/api/xbrl/companyfacts/${name}`;
    if (!Object.hasOwn(sourcePins, endpoint)) continue;
    const file = join(filingArchive, "outcome-objects", sha256(endpoint) + ".gz");
    const bytes = readFileSync(file);
    const original = gunzipSync(bytes);
    assert.equal(sha256(original), sourcePins[endpoint]);
    assert.equal(String(JSON.parse(original).cik).padStart(10, "0"), issuer);
    symlinkSync(file, join(scratch, "company-facts", name + ".gz"));
    factSources[name + ".gz"] = sha256(bytes);
  }

  // The temporary manifest points the established filing screen at full public
  // Company Facts. Its original decision rows, catalog pins and cutoff are intact.
  writeFileSync(join(scratch, "manifest.json"), JSON.stringify({ ...manifest, sources: { ...manifest.sources, ...factSources } }));
  const reportPath = join(scratch, "report.json");
  execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    "scripts/valuation-research-profitability.ts", scratch, scratch, reportPath]);
  const { data: receipt, hash: adaptedScreenSha256 } = read(reportPath);
  assert.equal(receipt.eligibleIssuers, eligible.size);
  assert.equal(receipt.formation, frozen.decision.date);
  const summarize = (comparison) => {
    const proxyIds = new Set(comparison.proxyTopFifth.map(({ securityId }) => securityId));
    return { pairedIssuers: comparison.pairedIssuers, clearsStandaloneFloor: comparison.pairedIssuers >= standaloneMinimum,
      selected: comparison.candidateTopFifth.length, changedSelections: comparison.candidateTopFifth.filter(({ securityId }) =>
        !proxyIds.has(securityId)).length, reversedPairs: comparison.reversedPairs };
  };
  const variants = ["balanceSheet", "cashFlowStatement"];
  const decisions = new Map(decisionRows.map((row) => [row.securityId, row]));
  const rows = receipt.rows.map((row) => {
    const decision = decisions.get(row.securityId);
    assert.equal(decision.issuerId, row.issuerId);
    return { ...row, size: sizes[fund], fairValueGap: decision.forecast.fairValueUpsidePct,
      shareholderIrr: decision.forecast.shareholderIrrPct, normalizedCashYield: decision.normalizedCashYield?.expectedReturnPct ?? null };
  });
  return { report: { size: sizes[fund], fund, decisionManifestSha256: frozen.manifestSha256, archivedSourceReceiptSha256, adaptedScreenSha256,
    eligibleIssuers: eligible.size, fullCompanyFacts: Object.keys(factSources).length,
    completeBalanceSheet: receipt.completeCandidateIssuers, completeCashFlowStatement: receipt.completeCashStatementCandidateIssuers,
    comparisons: Object.fromEntries(variants.map((variant) => [variant, Object.fromEntries(Object.entries(receipt.comparison[variant])
      .map(([proxy, comparison]) => [proxy, summarize(comparison)]))])) }, rows };
}

const scratch = mkdtempSync(join(tmpdir(), "amber-profitability-coverage-"));
try {
  const formations = ["2020q2", "2021q1"].map((quarter) => {
    const name = `operating-size-horizons-${quarter}`;
    const frozen = read(join(research, name + "-freeze.json"));
    const score = read(join(research, name + "-score.json"));
    assert.equal(frozen.data.registrationSha256, score.data.registrationSha256);
    assert.deepEqual(frozen.data.formation, score.data.formation);
    const cohorts = Object.keys(sizes).map((fund) => screen(join(archive, name), fund, frozen.data.formations[fund],
      score.data.cohortScores[fund], join(scratch, quarter, fund)));
    const rows = cohorts.flatMap((cohort) => cohort.rows);
    assert.equal(new Set(rows.map(({ issuerId }) => issuerId)).size, rows.length);
    return { date: frozen.data.formation.date, freezeSha256: frozen.hash, scoreSha256: score.hash, bySize: cohorts.map(({ report }) => report),
      totalEligibleIssuers: rows.length,
      pool: { balanceSheetWithOperatingCashProxy: rows.filter(({ candidate, operatingCashProxy }) => candidate !== null && operatingCashProxy !== null).length,
        cashFlowStatementWithOperatingCashProxy: rows.filter(({ cashStatementCandidate, operatingCashProxy }) => cashStatementCandidate !== null && operatingCashProxy !== null).length,
        cashFlowStatementWithOwnerCashProxy: rows.filter(({ cashStatementCandidate, ownerCashProxy }) => cashStatementCandidate !== null && ownerCashProxy !== null).length },
      rows, issuerIds: rows.map(({ issuerId }) => issuerId), pairedCashStatementIds: rows.filter(({ cashStatementCandidate, operatingCashProxy }) =>
        cashStatementCandidate !== null && operatingCashProxy !== null).map(({ issuerId }) => issuerId) };
  });
  const [first, later] = formations;
  const issuerCounts = (key) => {
    const previous = new Set(first[key]);
    const recurring = later[key].filter((issuer) => previous.has(issuer)).length;
    return { distinct: previous.size + later[key].length - recurring, recurring };
  };
  if (formationInputPath) writeFileSync(formationInputPath, JSON.stringify(formations.map(({ date, rows }) => ({ date, rows })), null, 2) + "\n",
    { flag: "wx" });
  console.log(JSON.stringify({ schemaVersion: 1, mode: "point-in-time-profitability-input-feasibility",
    standaloneMinimum, definitionReferenceSha256: read(join(research, "pilots/spy-2020q2/profitability-receipt.json")).hash,
    eligibleIssuersAcrossDates: issuerCounts("issuerIds"), cashStatementPairedIssuersAcrossDates: issuerCounts("pairedCashStatementIds"),
    formations: formations.map(({ rows: _rows, issuerIds: _issuerIds, pairedCashStatementIds: _pairedCashStatementIds, ...result }) => result) }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
