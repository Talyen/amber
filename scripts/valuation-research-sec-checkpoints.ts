import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  compactCompanyFacts, compactFilingCatalog, expectedFundamentalPeriodEnd, findOriginalTarget, firstReportedTarget,
  parseActualFacts, parseOriginalFilings, reviewedSplitFactor, type Horizon, type ReviewedSplitCoverage,
} from "./valuation-research-actuals.ts";
import type { CheckpointEvidence, CheckpointReceipt, CheckpointRow, TargetFiles } from "./valuation-research-checkpoint.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";
import { isDate } from "./valuation-research-time.ts";

type Comparable = NonNullable<ForecastRow["fundamentalAnchor"]>;
type ReportedTarget = Extract<ReturnType<typeof firstReportedTarget>, { facts: object }>;
export type Target = { securityId: string; issuerId: string; anchor: Comparable; previous?: ReportedTarget;
  splitCoverage?: ReviewedSplitCoverage };
type Pin = { name: string; sha256: string };
type IssuerOutcome = {
  issuerId: string; status: "observed" | "waiting-filing" | "no-new-comparable-fundamentals" | "source-unavailable";
  targetAccessions: string[];
  evidence: Pin[];
  missingSecurities: string[];
  detail?: string;
};

export type Edgardownload = (path: string) => Promise<Buffer>;
const sec = "https://data.sec.gov";
const dayMs = 86_400_000;

export function createResearchEdgarDownload(agent: string): Edgardownload {
  let ready = Promise.resolve();
  let startAfter = 0;
  let serverRetryAfter = 0;
  let stopped: string | null = null;
  return async (path) => {
    if (!/^\/(?:submissions\/CIK\d{10}(?:-submissions-\d+)?\.json|api\/xbrl\/companyfacts\/CIK\d{10}\.json)$/.test(path)) {
      throw new Error("Unexpected EDGAR checkpoint endpoint.");
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const dispatch = ready.then(async () => {
        if (stopped) throw new Error(stopped);
        const wait = Math.max(startAfter, serverRetryAfter) - performance.now();
        if (wait > 0) await delay(Math.ceil(wait));
        startAfter = performance.now() + 250;
        return { response: fetch(sec + path, {
          headers: { "User-Agent": agent, Accept: "application/json" }, signal: AbortSignal.timeout(20_000),
        }) };
      });
      ready = dispatch.then(() => undefined, () => undefined);
      let response: Response;
      try {
        response = await (await dispatch).response;
      } catch (error) {
        if (stopped || attempt === 2) throw error;
        await delay(500 * (attempt + 1));
        continue;
      }
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      const status = response.status;
      const retryAfter = response.headers.get("Retry-After");
      await response.body?.cancel();
      if (status === 429) {
        const seconds = retryAfter === null ? NaN : Number(retryAfter);
        const duration = Number.isFinite(seconds) ? seconds * 1000 :
          retryAfter ? Math.max(0, Date.parse(retryAfter) - Date.now()) : NaN;
        if (attempt === 2 || duration > 30_000) stopped = "EDGAR throttled the research batch. Retry in a later collection window.";
        else {
          serverRetryAfter = Math.max(serverRetryAfter, performance.now() + (Number.isFinite(duration) ? duration : 5000));
          continue;
        }
      }
      if (status === 403) stopped = "EDGAR denied access to the research batch.";
      if (status >= 500 && attempt < 2) {
        await delay(500 * (attempt + 1));
        continue;
      }
      throw new Error(`SEC HTTP ${status} for ${path}`);
    }
    throw new Error(`SEC request exhausted retries for ${path}`);
  };
}

export function checkpointCatalogShards(cik: string, catalog: Buffer, periodFrom: string, observedAt: string) {
  const root = JSON.parse(catalog.toString("utf8")) as {
    cik: string | number;
    filings: { files?: { name: string; filingFrom: string; filingTo: string }[] };
  };
  if (String(root.cik).padStart(10, "0") !== cik || !root.filings) throw new Error("Submissions response issuer mismatch.");
  const names = (root.filings.files ?? []).flatMap((shard) => {
    if (!new RegExp(`^CIK${cik}-submissions-\\d+\\.json$`).test(shard.name) ||
        !isDate(shard.filingFrom) || !isDate(shard.filingTo) || shard.filingFrom > shard.filingTo) {
      throw new Error("Invalid older SEC filing catalog metadata.");
    }
    return shard.filingTo < periodFrom || shard.filingFrom > observedAt.slice(0, 10) ? [] : [shard.name];
  });
  if (new Set(names).size !== names.length) throw new Error("Duplicated source SEC catalog shard.");
  return names;
}

export function checkpointFilings(cik: string, catalogues: Parameters<typeof parseOriginalFilings>[1],
  periodFrom: string, observedAt: string) {
  return parseOriginalFilings(cik, catalogues).filter(({ acceptedAt, periodEnd }) =>
    Date.parse(acceptedAt) <= Date.parse(observedAt) && periodEnd >= periodFrom);
}

export function earliestCheckpointPeriod(anchorPeriod: string, horizon: Horizon) {
  const target = Date.parse(expectedFundamentalPeriodEnd(anchorPeriod, horizon));
  return new Date(target - 445 * dayMs).toISOString().slice(0, 10);
}

const cashFields = ["operatingCashFlow", "capex", "stockCompensation"] as const;

function hasCashComponents(actual: ReportedTarget) {
  return cashFields.every((field) => actual.facts[field]?.length);
}

function addsComparableFundamentals(actual: ReturnType<typeof firstReportedTarget>, previous?: ReportedTarget,
  splitCoverage?: ReviewedSplitCoverage) {
  if (!actual.facts || actual.scopeChanged) return false;
  if (!previous) return !splitCoverage && (actual.revenue !== null || hasCashComponents(actual));
  if (actual.target.accession !== previous.target.accession || actual.target.acceptedAt !== previous.target.acceptedAt ||
      actual.target.periodEnd !== previous.target.periodEnd || (previous.annual &&
        (previous.annual.accession !== actual.annual?.accession || previous.annual.periodEnd !== actual.annual.periodEnd))) return false;
  const addsRevenue = previous.revenue === null && actual.revenue !== null;
  const addsCash = splitCoverage ? previous.cashFlowPerFormationShare === null && actual.cashFlowPerFormationShare !== null :
    !hasCashComponents(previous) && hasCashComponents(actual);
  if (!addsRevenue && !addsCash) return false;
  for (const field of ["revenue", ...cashFields, "dilutedShares"] as const) {
    const pinned = previous.facts[field];
    if (!pinned) continue;
    const current = actual.facts[field];
    if (pinned.length !== current?.length || pinned.some(({ accn, tag, start, end, val }, i) =>
      current[i].accn !== accn || current[i].tag !== tag || current[i].start !== start ||
      current[i].end !== end || current[i].val !== val)) return false;
  }
  return !previous.facts.discontinuingIncome || isDeepStrictEqual(previous.facts.discontinuingIncome, actual.facts.discontinuingIncome);
}

export function unfinishedOperatingTargets(forecasts: readonly ForecastRow[], previous?: CheckpointReceipt) {
  const prior = new Map(previous?.result.rows.map((row) => [row.securityId, row.actual]));
  return forecasts.flatMap((row): Target[] => {
    if (!row.fundamentalAnchor || !row.issuerId || !/^\d{10}$/.test(row.issuerId) ||
        (row.incumbent.route !== "operating" && row.checkout.route !== "operating")) return [];
    const existing = prior.get(row.securityId);
    if (existing && (existing.source.filedShareScales?.length || existing.scopeChange)) return [];
    const report = existing?.reported.facts ? existing.reported : undefined;
    const splitCoverage = existing?.source.splitCoverage;
    const missingReviewedShares = splitCoverage && report?.shareWithholding === "missing-aligned-diluted-shares";
    if (report && (report.scopeChanged || report.revenue !== null && hasCashComponents(report) && !missingReviewedShares)) return [];
    return [{ securityId: row.securityId, issuerId: row.issuerId, anchor: row.fundamentalAnchor, previous: report, splitCoverage }];
  });
}

export async function collectSecCheckpoint(input: {
  targets: Target[]; horizon: Horizon; formationDate: string; observedAt: string; directory: string;
  download: Edgardownload; retainOriginal?: (bytes: Buffer) => void;
}) {
  const cut = Date.parse(input.observedAt);
  if (!Number.isFinite(cut) || !isDate(input.formationDate) || ![1, 3, 5].includes(input.horizon)) {
    throw new Error("SEC checkpoint collection needs a formation date, a finite observation cutoff and a fundamental horizon.");
  }
  const batches = [...Map.groupBy(input.targets, ({ issuerId }) => issuerId)].sort(([a], [b]) => a.localeCompare(b));
  if (new Set(input.targets.map(({ securityId }) => securityId)).size !== input.targets.length ||
      batches.some(([issuer]) => !/^\d{10}$/.test(issuer))) throw new Error("The checkpoint SEC roster contains invalid or duplicate security identity.");
  const downloaded: { receipt: IssuerOutcome; rows: CheckpointRow[] }[] = [];
  const save = (name: string, bytes: Buffer) => {
    writeFileSync(join(input.directory, name), bytes, { flag: "wx" });
    return { name, sha256: sha256(bytes) };
  };
  const issuer = async (cik: string, members: Target[]) => {
    const evidence: Pin[] = [];
    const original = (name: string, bytes: Buffer): Pin => {
      input.retainOriginal?.(bytes);
      const pin = { name, sha256: sha256(bytes) };
      evidence.push(pin);
      return pin;
    };
    const accessions = new Set<string>();
    const rows: CheckpointRow[] = [];
    const finish = (status: IssuerOutcome["status"], detail?: string) => {
      const attached = new Set(rows.map(({ securityId }) => securityId));
      return { receipt: { issuerId: cik, status, targetAccessions: [...accessions].sort(), evidence,
        missingSecurities: members.filter(({ securityId }) => !attached.has(securityId)).map(({ securityId }) => securityId), detail }, rows };
    };
    try {
      const name = `CIK${cik}.json`;
      const catalog = await input.download(`/submissions/${name}`);
      const sourceCatalogs = [original(name, catalog)];
      const eligibleFrom = members.map(({ anchor }) => earliestCheckpointPeriod(anchor.periodEnd, input.horizon)).sort()[0];
      const catalogues = [{ name, bytes: catalog }];
      for (const shard of checkpointCatalogShards(cik, catalog, eligibleFrom, input.observedAt)) {
        const bytes = await input.download(`/submissions/${shard}`);
        catalogues.push({ name: shard, bytes });
        sourceCatalogs.push(original(shard, bytes));
      }
      const filings = checkpointFilings(cik, catalogues, eligibleFrom, input.observedAt);
      const targets = members.flatMap((member) => {
        const target = findOriginalTarget(filings, input.formationDate,
          expectedFundamentalPeriodEnd(member.anchor.periodEnd, input.horizon), member.anchor.fiscalPeriod);
        if (!target) return [];
        accessions.add(target.accession);
        return [member];
      });
      if (!targets.length) return finish("waiting-filing");
      const rawFacts = await input.download(`/api/xbrl/companyfacts/${name}`);
      const originalFacts = original(name, rawFacts);
      const compressed = compactCompanyFacts(rawFacts, cik, filings);
      const facts = parseActualFacts(compressed, cik, filings);
      const measured = [];
      for (const { securityId, anchor, previous, splitCoverage } of targets) {
        const actual = firstReportedTarget({
          filings, facts, formationPeriod: anchor.periodEnd, fiscalPeriod: anchor.fiscalPeriod, horizon: input.horizon,
          formationDate: input.formationDate, formationShares: anchor.shares,
          splitFactor: (filing) => reviewedSplitFactor(filing, splitCoverage),
        });
        if (addsComparableFundamentals(actual, previous, splitCoverage)) measured.push({ securityId, splitCoverage });
      }
      if (measured.length) {
        const files: TargetFiles = { filings: [save(name, compactFilingCatalog(cik, filings))],
          companyFacts: save(name + ".gz", compressed),
          originalSecResponses: { filings: sourceCatalogs, companyFacts: originalFacts, periodFrom: eligibleFrom, observedAt: input.observedAt } };
        for (const { securityId, splitCoverage } of measured) {
          rows.push({ securityId, actuals: splitCoverage ? { ...files, splitCoverage } : files });
        }
      }
      return finish(rows.length ? "observed" : "no-new-comparable-fundamentals");
    } catch (error) {
      return finish("source-unavailable", error instanceof Error ? error.message : String(error));
    }
  };
  await Promise.all(Array.from({ length: 6 }, async (_, offset) => {
    for (let index = offset; index < batches.length; index += 6) {
      const [cik, members] = batches[index];
      downloaded[index] = await issuer(cik, members);
    }
  }));
  const rows = downloaded.flatMap((item) => item.rows);
  const receipt = downloaded.map((item) => item.receipt);
  const issuerStatuses = Object.fromEntries([...Map.groupBy(receipt, ({ status }) => status)]
    .map(([status, issuers]) => [status, issuers.length]));
  return { rows, receipt, issuerStatuses };
}

export function attachCollectedFundamentals(
  binding: Pick<CheckpointEvidence, "quarter" | "horizon" | "decisionManifestSha256" | "entrySha256" | "observedAt">,
  collection: Awaited<ReturnType<typeof collectSecCheckpoint>>,
  previous?: { evidence: CheckpointEvidence; evidenceSha256: string },
): CheckpointEvidence {
  const old = previous?.evidence;
  if (old && (old.quarter !== binding.quarter || old.horizon !== binding.horizon ||
      old.decisionManifestSha256 !== binding.decisionManifestSha256 || old.entrySha256 !== binding.entrySha256)) {
    throw new Error("The prior checkpoint belongs to a different freeze.");
  }
  const rows = new Map(old?.rows.map((row) => [row.securityId, row]));
  for (const added of collection.rows) {
    const earlier = rows.get(added.securityId);
    const { actuals } = added;
    if (!actuals || earlier?.actuals?.filedShareScales?.length || earlier?.actuals?.scopeChange ||
        !isDeepStrictEqual(earlier?.actuals?.splitCoverage, actuals.splitCoverage)) {
      throw new Error("Automatic SEC collection cannot replace independently reconciled filing evidence.");
    }
    const supportingFiles = earlier?.actuals?.supportingFiles;
    rows.set(added.securityId, { ...earlier, ...added,
      actuals: supportingFiles?.length ? { ...actuals, supportingFiles } : actuals });
  }
  return {
    ...old, ...binding, schemaVersion: 1,
    supersedes: previous ? { sha256: previous.evidenceSha256, reason: "Append newly observable original SEC filing evidence." } : undefined,
    sources: { ...old?.sources, fundamentals: { ...old?.sources.fundamentals,
      source: "SEC EDGAR submissions and Company Facts", vintage: binding.observedAt } },
    benchmarks: old?.benchmarks ?? [], rows: [...rows.values()],
    secCollection: { observedAt: binding.observedAt, issuerStatuses: collection.issuerStatuses, securitiesAdded: collection.rows.length },
  };
}
