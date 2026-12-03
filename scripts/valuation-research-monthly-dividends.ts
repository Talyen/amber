import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { isDate } from "./valuation-research-time.ts";

type DividendInput = {
  report: string; sources: string; reportSha256: string; holdingReceiptSha256: string;
  series: "public" | "product"; quarter: string; month: string;
};
type Filing = { securityId: string; cik: string; ticker: string; date: string; status: string; amount: string };
type Filings = { reportSha256: string; listingVenue: "NYSE"; results: Filing[];
  availableDocuments?: number; candidateDocuments?: number };
type ClosingMark = { securityId: string; cik: string; ticker: string; classId: string | null; session: string;
  closeStatus: string; dateStatus: string; candidate: boolean; cashPerShare: string; primaryClose: string | null };
type Prices = { holdingScreenSha256: string; filingScreenSha256: string; candidateInputs: number; results: ClosingMark[] };
const corroboratedFiling = ({ status }: Filings["results"][number]) =>
  status === "explicit-ex-date" || status === "record-date-agrees";

export function monthlyDividendReviewPath(root: string, input: Pick<DividendInput, "series" | "quarter" | "month" | "reportSha256">) {
  assert.match(input.quarter, /^\d{4}q[1-4]$/);
  assert.ok(isDate(input.month + "-01"));
  assert.match(input.reportSha256, /^[a-f0-9]{64}$/);
  return join(root, "dividend-evidence", input.series, input.quarter, input.month, input.reportSha256);
}

function python(script: string, args: string[]) {
  return execFileSync(process.env.AMBER_SHADOW_PYTHON || "python3", [`scripts/valuation-research-${script}.py`, ...args],
    { maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
}

function summary(input: Pick<DividendInput, "series" | "quarter" | "month" | "reportSha256" | "holdingReceiptSha256">,
  files: Buffer, marks: Buffer | null) {
  const filings = JSON.parse(files.toString("utf8")) as Filings;
  const prices = marks ? JSON.parse(marks.toString("utf8")) as Prices : null;
  assert.equal(filings.reportSha256, input.reportSha256);
  assert.equal(filings.listingVenue, "NYSE");
  assert.equal(filings.availableDocuments, filings.candidateDocuments, "Retry original SEC documents before publishing.");
  const filingSha256 = sha256(files);
  const corroborated = filings.results.filter(corroboratedFiling);
  assert.equal(Boolean(prices), corroborated.length > 0);
  if (prices && marks) {
    assert.equal(prices.holdingScreenSha256, input.reportSha256);
    assert.equal(prices.filingScreenSha256, filingSha256);
    assert.equal(prices.results.length, corroborated.length);
    assert.ok(prices.results.every(({ closeStatus }) => closeStatus !== "no-cta-file"));
  }
  return { schemaVersion: 1, series: input.series, quarter: input.quarter, month: input.month,
    sourceReportSha256: input.reportSha256, sourceHoldingReceiptSha256: input.holdingReceiptSha256,
    status: filings.results.length ? "corroboration-recorded" : "no-nyse-chart-only-leads",
    chartOnlyLeads: filings.results.length, filingCorroborated: corroborated.length,
    matchedPrimaryCloses: prices?.results.filter(({ closeStatus }) => closeStatus === "matched-primary-close").length ?? 0,
    candidateReinvestmentInputs: prices?.candidateInputs ?? 0, filingSha256, ...(marks ? { priceSha256: sha256(marks) } : {}) };
}

type StoredDividendReceipt = ReturnType<typeof summary> & { recordedAt?: string };

function readStoredDividendReview(path: string, input: Parameters<typeof summary>[0], observedBy?: number,
  holdingReceiptTime?: (digest: string) => number | undefined) {
  const receiptPath = join(path, "receipt.json");
  if (!existsSync(receiptPath)) return null;
  const bytes = readFileSync(receiptPath);
  const { recordedAt, ...receipt } = JSON.parse(bytes.toString("utf8")) as StoredDividendReceipt;
  if (recordedAt !== undefined) assert.ok(Number.isFinite(Date.parse(recordedAt)) && Date.parse(recordedAt) <= Date.now());
  if (observedBy !== undefined && (!recordedAt || Date.parse(recordedAt) > observedBy)) return null;
  if (holdingReceiptTime) {
    const sourceTime = holdingReceiptTime(receipt.sourceHoldingReceiptSha256);
    assert.ok(sourceTime !== undefined && recordedAt && sourceTime <= Date.parse(recordedAt),
      "Dividend evidence must follow its original holding receipt.");
    input = { ...input, holdingReceiptSha256: receipt.sourceHoldingReceiptSha256 };
  }
  const filings = readFileSync(join(path, "filing-report.json"));
  const prices = receipt.priceSha256 ? readFileSync(join(path, "price-report.json")) : null;
  const verified = summary(input, filings, prices);
  assert.deepEqual(receipt, verified);
  return { receipt, receiptSha256: sha256(bytes), recordedAt, filings, prices };
}

export function readMonthlyDividendEvidence(root: string, input: Parameters<typeof summary>[0], observedBy: number,
  holdingReceiptTime?: (digest: string) => number | undefined) {
  const path = monthlyDividendReviewPath(root, input);
  const stored = readStoredDividendReview(path, input, observedBy, holdingReceiptTime);
  if (!stored) return null;
  const { receipt, receiptSha256, recordedAt, filings, prices } = stored;
  return { receiptSha256, recordedAt: recordedAt!, sourceReportSha256: receipt.sourceReportSha256,
    sourceHoldingReceiptSha256: receipt.sourceHoldingReceiptSha256, filingSha256: receipt.filingSha256, priceSha256: receipt.priceSha256,
    filings: (JSON.parse(filings.toString("utf8")) as Filings).results,
    prices: prices ? (JSON.parse(prices.toString("utf8")) as Prices).results : [] };
}

export function runMonthlyDividendReview(root: string, input: DividendInput, mode: "collect" | "replay") {
  assert.equal(sha256(readFileSync(input.report)), input.reportSha256);
  const review = monthlyDividendReviewPath(root, input);
  const cta = resolve(root, "dividend-evidence", "cta");
  const filed = join(review, "filing-report.json");
  const prices = join(review, "price-report.json");
  const originalReceipt = join(review, "receipt.json");
  if (mode === "collect") {
    const stored = readStoredDividendReview(review, input);
    if (stored) return { ...stored.receipt, ...(stored.recordedAt ? { recordedAt: stored.recordedAt } : {}), reused: true };
  }
  mkdirSync(resolve(review, ".."), { recursive: true, mode: 0o700 });
  const attempts = review + ".attempts";
  const work = mkdtempSync(join(resolve(review, ".."), ".dividends-"));
  try {
    if (mode === "collect" && existsSync(attempts)) {
      const latest = readdirSync(attempts).filter((name) => /^\d+-\.dividends-[A-Za-z0-9]+$/.test(name)).sort().at(-1);
      if (latest) {
        for (const name of ["sec", "prices"]) {
          const source = join(attempts, latest, name);
          if (existsSync(source)) cpSync(source, join(work, name), { recursive: true });
        }
      }
    }
    const holdings = join(work, "holdings");
    mkdirSync(holdings, { mode: 0o700 });
    symlinkSync(resolve(input.report), join(holdings, "report.json"));
    symlinkSync(resolve(input.sources), join(holdings, "sources"));
    const archive = mode === "replay" ? review : work;
    const filingSources = join(archive, "sec");
    const priceSources = join(archive, "prices");
    if (mode === "collect" && existsSync(filingSources)) {
      for (const name of readdirSync(filingSources).filter((file) => /^(?:search|document)-.*\.json$/.test(file))) {
        const path = join(filingSources, name);
        if (!JSON.parse(readFileSync(path, "utf8")).failure) continue;
        const failures = join(work, "sec-attempts");
        mkdirSync(failures, { recursive: true, mode: 0o700 });
        renameSync(path, join(failures, Date.now() + "-" + name));
      }
    }
    const filings = python("public-dividend-filings", [mode, join(holdings, "report.json"), filingSources, "--nyse-only"]);
    const parsed = JSON.parse(filings.toString("utf8")) as Filings;
    assert.equal(parsed.availableDocuments, parsed.candidateDocuments, "Retry original SEC documents before publishing.");
    const sessions = [...new Set(parsed.results.filter(corroboratedFiling).map(({ date }) => date))].sort();
    let priceReport: Buffer | null = null;
    if (sessions.length) {
      for (const date of sessions) assert.ok(isDate(date));
      if (mode === "collect") {
        mkdirSync(cta, { recursive: true, mode: 0o700 });
        mkdirSync(priceSources, { recursive: true, mode: 0o700 });
        for (const date of sessions) {
          try {
            python("cta-download", [cta, date]);
          } catch (error) {
            // Another collector may have completed the same immutable file meanwhile.
            if (!existsSync(join(cta, date.replaceAll("-", "") + ".cta-source.json"))) throw error;
            python("cta-download", [cta, date]);
          }
        }
      }
      const stagingFilings = join(work, "filing-report.json");
      writeFileSync(stagingFilings, filings, { mode: 0o600 });
      priceReport = python("public-dividend-prices", [holdings, stagingFilings, priceSources, "--cta-directory", cta,
        ...(mode === "collect" ? ["--collect-exceptions"] : [])]);
    }
    const receipt = summary(input, filings, priceReport);
    if (mode === "replay") {
      assert.ok(filings.equals(readFileSync(filed)));
      if (priceReport) assert.ok(priceReport.equals(readFileSync(prices)));
      const stored = readStoredDividendReview(review, input);
      assert.ok(stored);
      assert.deepEqual(receipt, stored.receipt);
      return { ...receipt, ...(stored.recordedAt ? { recordedAt: stored.recordedAt } : {}), replayed: true };
    }
    if (!sessions.length) writeFileSync(join(work, "filing-report.json"), filings, { mode: 0o600 });
    if (priceReport) writeFileSync(join(work, "price-report.json"), priceReport, { mode: 0o600 });
    const published = { ...receipt, recordedAt: new Date().toISOString() };
    writeFileSync(join(work, "receipt.json"), encode(published), { mode: 0o600 });
    rmSync(holdings, { recursive: true, force: true });
    try {
      renameSync(work, review);
    } catch (error) {
      if (!existsSync(originalReceipt)) throw error;
      return runMonthlyDividendReview(root, input, "collect");
    }
    return published;
  } catch (error) {
    if (mode === "collect") {
      mkdirSync(attempts, { recursive: true, mode: 0o700 });
      renameSync(work, join(attempts, Date.now() + "-" + basename(work)));
    }
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
