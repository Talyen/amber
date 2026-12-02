import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { selectTopFifth } from "../scripts/valuation-research-portfolio.ts";
import { readPublicFormationSummary, summarizePublicFormation } from "../scripts/valuation-research-public-formation-summary.ts";

const decision = { date: "2026-12-31", closeAt: "2026-12-31T21:00:00.000Z" };
function fixture() {
  const catalog = Array.from({ length: 51 }, (_, index) => ({ securityId: `id-${index}`,
    cik: `issuer-${index === 50 ? 0 : index}`, size: index < 26 ? "mid" : "small", disposition: "operating-history-candidate" }));
  catalog.push({ securityId: "unscored", cik: "issuer-unscored", size: "small", disposition: "operating-history-candidate" });
  catalog.push({ securityId: "unidentified", cik: null as unknown as string, size: "large", disposition: "unresolved-identity" });
  const financial = catalog.filter(({ disposition }) => disposition === "operating-history-candidate")
    .map(({ securityId, cik, size }) => ({ securityId, cik, size, evidence: securityId === "unscored"
      ? { status: "company-facts-unavailable" } : { status: "operating-financial-inputs-available", inputs: {} } }));
  const rows = financial.filter(({ evidence }) => evidence.status === "operating-financial-inputs-available")
    .map(({ securityId, cik, size }, index) => ({ securityId, issuerId: cik, size,
      checkout: { rankShareholderIrrPct: index % 5 }, controls: { returnPct: 50 - index } }));
  const pairs = Object.fromEntries(["combined", "large", "mid", "small"].map((group) => {
    const members = group === "combined" ? rows : rows.filter(({ size }) => size === group);
    return [group, { irr: selectTopFifth(members.map(({ securityId, issuerId, checkout }) =>
      ({ securityId, issuerId, score: checkout.rankShareholderIrrPct })), 50),
    cashYield: selectTopFifth(members.map(({ securityId, issuerId, controls }) =>
      ({ securityId, issuerId, score: controls.returnPct })), 50) }];
  }));
  return { catalog, financial, rows: rows as unknown as Parameters<typeof summarizePublicFormation>[2], pairs };
}

test("formation summary keeps screened attrition and counts the paired floor by distinct issuer", () => {
  const { catalog, financial, rows, pairs } = fixture();
  const result = summarizePublicFormation(catalog, financial, rows, pairs, 50);
  assert.deepEqual(result.screenedRoster, { securities: 53, identifiedIssuers: 51, securitiesWithoutIssuer: 1 });
  assert.equal(result.financialCandidates.securities, 52);
  assert.equal(result.financialStatus["company-facts-unavailable"].securities, 1);
  assert.equal(result.fundSleeves.small.financialInputsAvailable.securities, 25);
  assert.equal(result.marketCapRankings.combined.eligibleSecurities, 51);
  assert.equal(result.marketCapRankings.combined.eligibleIssuers, 50);
  assert.equal(result.marketCapRankings.combined.status, "formed");
  assert.equal(result.marketCapRankings.mid.status, "below-minimum");
  assert.equal(result.marketCapRankings.mid.selectedIrrSecurities, 0);
  assert.throws(() => summarizePublicFormation(catalog, financial.slice(1), rows, pairs, 50), /Financial candidates/);
  assert.throws(() => summarizePublicFormation(catalog, financial, rows, { ...pairs, combined: pairs.mid }, 50), /Frozen combined/);
});

test("formation summary reads the same hash-pinned inputs as the frozen forecast", (t) => {
  const root = mkdtempSync(join(tmpdir(), "amber-formation-summary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { catalog, financial, rows, pairs } = fixture();
  const path = join(root, "decision-backup");
  mkdirSync(path);
  const write = (name: string, contents: unknown) => {
    const bytes = Buffer.from(encode(contents));
    writeFileSync(join(path, name), bytes);
    return sha256(bytes);
  };
  const catHash = write("cat-ledger.json", catalog);
  const catalogHash = write("catalog-intake.json", { outputLedgerSha256: catHash });
  const financialHash = write("financial-ledger.json", financial);
  const reportHash = write("financial-report.json", { decision, catalogReceiptSha256: catalogHash, outputLedgerSha256: financialHash });
  const result = readPublicFormationSummary(root, decision, { "financial-report.json": reportHash }, rows, pairs, 50);
  assert.equal(result?.screenedRoster.securities, 53);
  assert.equal(result?.catalogReceiptSha256, catalogHash);
  writeFileSync(join(path, "cat-ledger.json"), "changed");
  assert.throws(() => readPublicFormationSummary(root, decision, { "financial-report.json": reportHash }, rows, pairs, 50), /Missing pinned/);
  assert.equal(readPublicFormationSummary(root, decision, undefined, rows, undefined, 50), null);
});
