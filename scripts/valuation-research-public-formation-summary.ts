import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth } from "./valuation-research-portfolio.ts";
import type { PublicRankPair } from "./valuation-research-public-portfolio-controls.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";

type CatalogRow = { securityId: string; cik: string | null; size: string; disposition: string };
type FinancialRow = { securityId: string; cik: string; size: string; evidence: { status: string; inputs?: unknown } | null };
type RankedRow = Pick<ForecastRow, "issuerId" | "securityId" | "size" | "checkout" | "controls">;
type Session = { date: string; closeAt: string };

function roster(rows: readonly { cik: string | null }[]) {
  return { securities: rows.length, identifiedIssuers: new Set(rows.flatMap(({ cik }) => cik ? [cik] : [])).size,
    securitiesWithoutIssuer: rows.filter(({ cik }) => !cik).length };
}

export function summarizePublicFormation(catalog: readonly CatalogRow[], financial: readonly FinancialRow[],
  rows: readonly RankedRow[], pairs: Record<string, PublicRankPair>, minimumIssuers: number) {
  assert.ok(Number.isInteger(minimumIssuers) && minimumIssuers > 0);
  assert.equal(new Set(catalog.map(({ securityId }) => securityId)).size, catalog.length);
  assert.equal(new Set(financial.map(({ securityId }) => securityId)).size, financial.length);
  const expected = catalog.filter(({ disposition }) => disposition === "operating-history-candidate")
    .map(({ securityId, cik, size }) => [securityId, cik, size]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const actual = financial.map(({ securityId, cik, size }) => [securityId, cik, size])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  assert.deepEqual(actual, expected, "Financial candidates must cover the pinned operating-history roster.");
  const disposition = Object.fromEntries([...Map.groupBy(catalog, ({ disposition }) => disposition)]
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, members]) => [key, roster(members)]));
  const financialStatus = Object.fromEntries([...Map.groupBy(financial, ({ evidence }) => evidence?.status ?? "company-facts-unavailable")]
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, members]) => [key, roster(members)]));
  const fundSleeves = Object.fromEntries(["large", "mid", "small"].map((size) => {
    const listed = catalog.filter((row) => row.size === size);
    const candidates = financial.filter((row) => row.size === size);
    return [size, { screenedRoster: roster(listed), financialCandidates: roster(candidates),
      financialInputsAvailable: roster(candidates.filter(({ evidence }) => Boolean(evidence?.inputs))) }];
  }));
  const rankings = Object.fromEntries(["combined", "large", "mid", "small"].map((group) => {
    const groupRows = group === "combined" ? rows : rows.filter(({ size }) => size === group);
    const paired = groupRows.flatMap(({ issuerId, securityId, checkout, controls }) =>
      issuerId && checkout.rankShareholderIrrPct !== null && controls?.returnPct != null
        ? [{ issuerId, securityId, irr: checkout.rankShareholderIrrPct, cashYield: controls.returnPct }] : []);
    const irr = selectTopFifth(paired.map(({ issuerId, securityId, irr }) => ({ issuerId, securityId, score: irr })), minimumIssuers);
    const yieldRank = selectTopFifth(paired.map(({ issuerId, securityId, cashYield }) => ({ issuerId, securityId, score: cashYield })), minimumIssuers);
    assert.deepEqual(pairs[group]?.irr, irr, `Frozen ${group} IRR ranking differs from its forecast rows.`);
    assert.deepEqual(pairs[group]?.cashYield, yieldRank, `Frozen ${group} cash-yield ranking differs from its forecast rows.`);
    const identities = (items: typeof irr.eligible) => items.map(({ securityId, issuerId }) => `${securityId}/${issuerId}`).sort();
    assert.deepEqual(identities(irr.eligible), identities(yieldRank.eligible), `Frozen ${group} rankings do not share the same eligible classes.`);
    const overlap = new Set(yieldRank.intended.map(({ securityId }) => securityId));
    return [group, { eligibleSecurities: irr.eligible.length, eligibleIssuers: irr.issuerCount, minimumIssuers,
      status: irr.issuerCount >= minimumIssuers ? "formed" : "below-minimum",
      selectedIrrSecurities: irr.intended.length, selectedCashYieldSecurities: yieldRank.intended.length,
      selectedByBoth: irr.intended.filter(({ securityId }) => overlap.has(securityId)).length }];
  }));
  return { screenedRoster: roster(catalog), catalogDisposition: disposition,
    financialCandidates: roster(financial), financialStatus, fundSleeves, marketCapRankings: rankings,
    scope: "Formation coverage and frozen ranks only; no entry execution or future outcomes." };
}

// The forecast pins the financial receipt; that receipt pins the catalog and both
// ledgers. Read the same retained source bytes rather than a new public download.
export function readPublicFormationSummary(archive: string, decision: Session, receiptSha256: Record<string, string> | undefined,
  rows: readonly RankedRow[], pairs: Record<string, PublicRankPair> | undefined, minimumIssuers: number) {
  if (!receiptSha256?.["financial-report.json"]) return null; // Older pre-registration archives.
  assert.ok(pairs, "A pinned public forecast must retain its paired rankings.");
  const attempts = join(archive, "decision", "price-attempts");
  const roots = [join(archive, "decision"), join(archive, "decision-backup"),
    ...(existsSync(attempts) ? readdirSync(attempts).filter((name) => /^attempt-[A-Za-z0-9]+$/.test(name))
      .map((name) => join(attempts, name)) : [])];
  const pinned = (name: string, hash: string) => {
    assert.match(hash, /^[a-f0-9]{64}$/);
    const path = roots.map((root) => join(root, name)).find((file) => existsSync(file) && sha256(readFileSync(file)) === hash);
    assert.ok(path, `Missing pinned public formation source ${name}.`);
    return readFileSync(path);
  };
  const reportBytes = pinned("financial-report.json", receiptSha256["financial-report.json"]);
  const report = JSON.parse(reportBytes.toString("utf8")) as { decision: Session; outputLedgerSha256: string; catalogReceiptSha256: string };
  assert.deepEqual(report.decision, decision);
  const financial = JSON.parse(pinned("financial-ledger.json", report.outputLedgerSha256).toString("utf8")) as FinancialRow[];
  const catalogReceipt = JSON.parse(pinned("catalog-intake.json", report.catalogReceiptSha256).toString("utf8")) as { outputLedgerSha256: string };
  const catalog = JSON.parse(pinned("cat-ledger.json", catalogReceipt.outputLedgerSha256).toString("utf8")) as CatalogRow[];
  return { financialReceiptSha256: receiptSha256["financial-report.json"],
    catalogReceiptSha256: report.catalogReceiptSha256, ...summarizePublicFormation(catalog, financial, rows, pairs, minimumIssuers) };
}
