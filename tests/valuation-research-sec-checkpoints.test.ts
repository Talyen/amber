import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import {
  attachCollectedFundamentals, collectSecCheckpoint, createResearchEdgarDownload,
} from "../scripts/valuation-research-sec-checkpoints.ts";
import { firstReportedTarget, readActualFacts, readOriginalFilings } from "../scripts/valuation-research-actuals.ts";
import type { CheckpointEvidence } from "../scripts/valuation-research-checkpoint.ts";

test("SEC checkpoint collection pins the first original filing, fetches the relevant catalog shard and withholds unverified share units", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "amber-matured-sec-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const issuerId = "0000001234";
  const prefix = `CIK${issuerId}`;
  const original = "0000001234-26-000003";
  const annual = "0000001234-26-000001";
  const later = "0000001234-26-000004";
  const columns = (ids: string[], types: string[], periods: string[], filed: string[]) => ({
    accessionNumber: ids, form: types, reportDate: periods, filingDate: filed,
    acceptanceDateTime: filed.map((date) => `${date}T15:00:00Z`),
    primaryDocument: ids.map((id) => id + ".htm"),
  });
  const submissions = Buffer.from(JSON.stringify({
    cik: Number(issuerId), filings: {
      recent: columns([later, original], ["10-Q", "10-Q"], ["2026-09-30", "2026-09-30"], ["2026-11-06", "2026-10-30"]),
      files: [
        { name: prefix + "-submissions-001.json", filingFrom: "2025-08-01", filingTo: "2026-02-20" },
        { name: prefix + "-submissions-002.json", filingFrom: "2018-01-01", filingTo: "2021-02-20" },
      ],
    },
  }));
  const history = Buffer.from(JSON.stringify(columns([annual], ["10-K"], ["2025-12-31"], ["2026-02-10"])));
  const facts = Buffer.from(JSON.stringify({ cik: Number(issuerId), facts: { "us-gaap": {
    Revenues: { units: { USD: [
      { accn: annual, start: "2025-01-01", end: "2025-12-31", val: 120e6 },
      { accn: original, start: "2026-01-01", end: "2026-09-30", val: 110e6 },
      { accn: original, start: "2025-01-01", end: "2025-09-30", val: 95e6 },
      { accn: later, start: "2026-01-01", end: "2026-09-30", val: 900e6 },
    ] } },
  } } }));
  const paths = new Map([
    [`/submissions/${prefix}.json`, submissions],
    [`/submissions/${prefix}-submissions-001.json`, history],
    [`/api/xbrl/companyfacts/${prefix}.json`, facts],
  ]);
  const requested: string[] = [];
  const result = await collectSecCheckpoint({
    targets: ["class-A", "class-B"].map((securityId) => ({
      securityId, issuerId, anchor: { fiscalPeriod: "Q3", periodEnd: "2025-09-30", shares: 10, revenue: 100 },
    })),
    horizon: 1, formationDate: "2025-12-31", observedAt: "2026-12-31T23:00:00Z", directory,
    async download(path) {
      requested.push(path);
      const response = paths.get(path);
      assert.ok(response, path);
      return response;
    },
  });
  assert.deepEqual(requested, [...paths.keys()]);
  assert.deepEqual(result.issuerStatuses, { observed: 1 });
  assert.deepEqual(result.rows.map(({ securityId }) => securityId), ["class-A", "class-B"]);
  assert.deepEqual(result.receipt[0].targetAccessions, [original]);
  const collected = result.rows[0].actuals!;
  assert.equal(collected.originalSecResponses?.companyFacts.sha256, sha256(facts));
  assert.equal(collected.filings[0].sha256, sha256(readFileSync(join(directory, collected.filings[0].name))));
  assert.equal(collected.splitCoverage, undefined);
  const filings = readOriginalFilings(directory, issuerId, collected.filings.map(({ name }) => name));
  const actual = firstReportedTarget({
    filings, facts: readActualFacts(join(directory, collected.companyFacts.name), issuerId, filings), formationPeriod: "2025-09-30",
    fiscalPeriod: "Q3", horizon: 1, formationDate: "2025-12-31", formationShares: 10, splitFactor: () => null,
  });
  assert.equal(actual.target?.accession, original);
  assert.equal(actual.revenue, 135);
  assert.equal(actual.cashFlowPerFormationShare, null);
  assert.equal(actual.shareWithholding, "missing-aligned-diluted-shares");

  await t.test("collects cash independently and adds facts only from the unchanged original filing", async () => {
    const testFacts = JSON.parse(facts.toString());
    const tags = testFacts.facts["us-gaap"];
    for (const [tag, unit, values] of [
      ["NetCashProvidedByUsedInOperatingActivities", "USD", [30, 28, 20]],
      ["PaymentsToAcquirePropertyPlantAndEquipment", "USD", [7, 6, 5]],
      ["ShareBasedCompensation", "USD", [3, 2, 2]],
      ["WeightedAverageNumberOfDilutedSharesOutstanding", "shares", [10, 10, 10]],
    ] as const) {
      tags[tag] = { units: { [unit]: tags.Revenues.units.USD.slice(0, 3).map((row: object, index: number) =>
        ({ ...row, val: values[index] * 1e6 })) } };
    }
    const enhanced = Buffer.from(JSON.stringify(testFacts));
    const anchor = { fiscalPeriod: "Q3" as const, periodEnd: "2025-09-30", shares: 10, revenue: 100 };
    const target = { securityId: "class-A", issuerId, anchor };
    function collect(name: string, source: Buffer, previous?: typeof actual) {
      const scratch = join(directory, name);
      mkdirSync(scratch);
      return collectSecCheckpoint({
        targets: [{ ...target, previous: previous?.facts ? previous : undefined }],
        horizon: 1, formationDate: "2025-12-31", observedAt: "2026-12-31T23:00:00Z", directory: scratch,
        async download(path) {
          const bytes = path.startsWith("/api/") ? source : paths.get(path);
          assert.ok(bytes, path);
          return bytes;
        },
      });
    }
    function replay(name: string, files: NonNullable<CheckpointEvidence["rows"][number]["actuals"]>) {
      const scratch = join(directory, name);
      const filings = readOriginalFilings(scratch, issuerId, files.filings.map(({ name }) => name));
      return firstReportedTarget({
        filings, facts: readActualFacts(join(scratch, files.companyFacts.name), issuerId, filings),
        formationPeriod: anchor.periodEnd, fiscalPeriod: anchor.fiscalPeriod, horizon: 1,
        formationDate: "2025-12-31", formationShares: anchor.shares, splitFactor: () => 1,
      });
    }

    const amended = await collect("enriched", enhanced, actual);
    assert.equal(amended.rows.length, 1);
    const complete = replay("enriched", amended.rows[0].actuals!);
    assert.equal(complete.target?.accession, original);
    assert.equal(complete.revenue, 135);
    assert.equal(complete.cashFlowPerFormationShare, 2.7);
    assert.equal(amended.rows[0].actuals!.splitCoverage, undefined);

    const repeated = await collect("repeated", enhanced, complete);
    assert.deepEqual(repeated.issuerStatuses, { "no-new-comparable-fundamentals": 1 });
    assert.equal(repeated.rows.length, 0);

    tags.Revenues.units.USD[1].val += 1e6;
    const revised = await collect("revised", Buffer.from(JSON.stringify(testFacts)), actual);
    assert.equal(revised.rows.length, 0);

    tags.Revenues.units.USD = tags.Revenues.units.USD.slice(-1);
    const cashOnly = await collect("cash-only", Buffer.from(JSON.stringify(testFacts)));
    assert.equal(cashOnly.rows.length, 1);
    const cash = replay("cash-only", cashOnly.rows[0].actuals!);
    assert.equal(cash.target?.accession, original);
    assert.equal(cash.revenue, null);
    assert.equal(cash.cashFlowPerFormationShare, 2.7);
  });

  const binding = { quarter: "2025q4", horizon: 1 as const, decisionManifestSha256: "d".repeat(64),
    entrySha256: "e".repeat(64), observedAt: "2026-12-31T23:00:00Z" };
  const old: CheckpointEvidence = {
    ...binding, schemaVersion: 1, sources: { wealth: { source: "fixture", vintage: "fixture", usage: "fixture",
      method: "raw-closes-with-reconciled-actions" } },
    benchmarks: [], rows: [{ securityId: "class-A", netBounds: { lower: 0, upper: 1, source: "fixture" } }],
  };
  const merged = attachCollectedFundamentals(binding, result, { evidence: old, evidenceSha256: "1".repeat(64) });
  assert.equal(merged.rows[0].netBounds?.source, "fixture");
  assert.equal(merged.sources.wealth?.source, "fixture");
  assert.equal(merged.supersedes?.sha256, "1".repeat(64));
  assert.equal(merged.secCollection?.securitiesAdded, 2);
  old.rows[0].actuals = { ...collected, splitCoverage: { through: "2026-12-31", source: "verified fixture", changes: [] } };
  assert.throws(() => attachCollectedFundamentals(binding, result, { evidence: old, evidenceSha256: "1".repeat(64) }),
    /cannot replace independently reconciled/);
});

test("SEC collector stops a throttled batch without issuing more requests", async () => {
  const real = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(null, { status: 429, headers: { "Retry-After": "3600" } });
  };
  try {
    const download = createResearchEdgarDownload("AmberStocks fixture");
    await assert.rejects(download("/submissions/CIK0000001234.json"), /SEC HTTP 429/);
    await assert.rejects(download("/submissions/CIK0000004321.json"), /throttled the research batch/);
    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = real;
  }
});
