import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { compactFilingCatalog, firstReportedTarget, readActualFacts, type OriginalFiling } from "../scripts/valuation-research-actuals.ts";
import { scoreFundamentalForecasts } from "../scripts/valuation-research-fundamentals.ts";

test("first-reported TTM cash aligns annual and interim split bases and preserves filed share corrections", () => {
  const directory = mkdtempSync(join(tmpdir(), "amber-first-report-"));
  try {
    const issuerId = "0000000042";
    const annual = { accession: "0000000042-20-000001", periodEnd: "2020-12-31", filed: "2021-02-15", form: "10-K" } as const;
    const first = { accession: "0000000042-21-000002", periodEnd: "2021-03-31", filed: "2021-05-01", form: "10-Q" } as const;
    const later = { ...first, accession: "0000000042-21-000003", filed: "2021-05-03" };
    const filings: OriginalFiling[] = [later, first, annual].map((item) => ({
      ...item, acceptedAt: item.filed + "T14:00:00Z", source: `https://example.test/${item.accession}`,
    }));
    const fact = (filing: typeof annual | typeof first | typeof later, start: string, end: string, val: number) =>
      ({ accn: filing.accession, start, end, val });
    const periods = (fy: number, latest: number, comparative: number) => [
      fact(annual, "2020-01-01", "2020-12-31", fy),
      fact(first, "2021-01-01", "2021-03-31", latest),
      fact(first, "2020-01-01", "2020-03-31", comparative),
    ];
    const report = join(directory, "facts.json.gz");
    const facts = {
      Revenues: { units: { USD: periods(600e6, 190e6, 120e6) } },
      NetCashProvidedByUsedInOperatingActivities: { units: { USD: periods(100e6, 25e6, 15e6) } },
      PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: periods(10e6, 5e6, 3e6) } },
      ShareBasedCompensation: { units: { USD: periods(3e6, 1e6, 1e6) } },
      WeightedAverageNumberOfDilutedSharesOutstanding: { units: { shares: periods(10e6, 40, 40) } },
    };
    const store = () => writeFileSync(report, gzipSync(JSON.stringify({ cik: 42, facts: { "us-gaap": facts } })));
    const read = (formationShares: number | null) => firstReportedTarget({
      filings, facts: readActualFacts(report, issuerId, filings, [{
        issuerId, accession: first.accession, values: [40], multiplier: 1e6, source: filings[1].source,
      }]),
      formationPeriod: "2020-03-31", fiscalPeriod: "Q1", horizon: 1, formationDate: "2020-06-30",
      formationShares, splitFactor: (filing) => filing.accession === annual.accession ? 1 : 4,
    });
    store();
    const reconciled = read(10);
    assert.equal(reconciled.target?.accession, first.accession);
    assert.equal(reconciled.revenue, 670);
    assert.equal(reconciled.actualSharesInFormationUnits, 10);
    assert.equal(reconciled.cashFlowPerFormationShare, 9.5);
    assert.equal(reconciled.facts?.dilutedShares?.[1].shareScale?.reported, 40);
    assert.equal(read(null).cashFlowPerFormationShare, null);
    assert.equal(read(0.01).shareWithholding, "unreconciled-share-change");

    facts.ShareBasedCompensation.units.USD[1] = fact(later, "2021-01-01", "2021-03-31", 1e6);
    store();
    assert.equal(read(10).cashFlowPerFormationShare, null);
    assert.equal(read(10).target?.accession, first.accession);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("first-reported cash requires original filing evidence for a split after period end", () => {
  const directory = mkdtempSync(join(tmpdir(), "amber-verified-split-"));
  try {
    const issuerId = "0000000042";
    const decisionDate = "2019-06-28";
    const through = "2020-06-29";
    const revision = "a".repeat(32);
    const accession = "0000000042-20-000001";
    const source = "https://www.sec.gov/Archives/edgar/data/42/000000004220000001/report.htm";
    const filename = `CIK${issuerId}.json`;
    const periodEnd = "2020-03-31";
    const freeze = join(directory, "forecast.json");
    const reconciliation = join(directory, "policy.json");
    const store = (name: string, contents: unknown) => writeFileSync(join(directory, name), JSON.stringify(contents));
    store("forecast.json", { schemaVersion: 2, decisionDate, decisionLedgerSha256: "ledger", rows: [{
      securityId: "equity", issuerId, ticker: "XYZ", stage: "positive-cash-flow",
      anchor: { periodEnd: "2019-03-31", fiscalPeriod: "FY", revenue: 100, revenuePerShare: 10, shares: 10 },
      paths: [{ horizon: 1, forecastRevenue: 100, forecastCash: 4, persistenceRevenue: 100, persistenceCash: 4,
        normalizedRevenue: 100, normalizedCash: 4 }],
    }] });
    store("receipts.json", { decisionLedgerSha256: "ledger", results: { [issuerId]: { status: "available", sources: [filename] } } });
    writeFileSync(join(directory, filename), compactFilingCatalog(issuerId, [
      { accession, periodEnd, form: "10-K", filed: "2020-04-20", acceptedAt: "2020-04-20T18:00:00Z", source },
    ]));
    const fact = (val: number, unit = "USD") => ({ units: { [unit]: [{ accn: accession, start: "2019-04-01", end: periodEnd, val }] } });
    const filingFacts = {
      Revenues: fact(100e6), NetCashProvidedByUsedInOperatingActivities: fact(50e6),
      PaymentsToAcquirePropertyPlantAndEquipment: fact(8e6), ShareBasedCompensation: fact(2e6),
    };
    const storeFacts = (includeTaggedShares: boolean) => writeFileSync(join(directory, `${filename}.gz`), gzipSync(JSON.stringify({
      cik: 42, facts: { "us-gaap": { ...filingFacts,
        ...(includeTaggedShares ? { WeightedAverageNumberOfDilutedSharesOutstanding: fact(40e6, "shares") } : {}),
      } },
    })));
    storeFacts(true);
    store("filing-splits-01.json", { query_execution_status: "Success",
      sql_query: `SELECT act_symbol,ex_date,to_factor,for_factor FROM split AS OF '${revision}' WHERE act_symbol IN ("XYZ") AND ex_date>'${decisionDate}' AND ex_date<='${through}' ORDER BY act_symbol,ex_date LIMIT 500`,
      rows: [{ act_symbol: "XYZ", ex_date: "2020-04-03", to_factor: "4", for_factor: "1" }],
    });
    const policy = { schemaVersion: 1, splitArchiveThrough: through, splitArchiveRevision: revision, filedShareScales: [],
      excludeSplitRows: [{ ticker: "XYZ", date: "2020-04-03", factor: 4, source, reason: "Distribution date" }],
      verifiedSplits: [{ ticker: "XYZ", issuerId, date: "2020-04-06", factor: 4, source }],
    };
    const score = (current: unknown) => {
      store("policy.json", current);
      return scoreFundamentalForecasts(freeze, directory, directory, directory, reconciliation).rows[0].actuals[0];
    };
    assert.equal(score(policy).cashFlowPerFormationShare, null);
    const reportedSplitBases = [{ issuerId, accession, date: "2020-04-06", source }];
    assert.equal(score({ ...policy, reportedSplitBases }).cashFlowPerFormationShare, 4);
    assert.throws(() => score({ ...policy, excludeSplitRows: [] }), /lacks matching independent evidence/);
    const changed = score({ ...policy, reportedSplitBases, shareScopeChanges: [
      { issuerId, date: "2020-03-01", source, reason: "Completed spin-off" },
    ] });
    assert.equal(changed.revenue, 100);
    assert.equal(changed.cashFlowPerFormationShare, null);
    assert.equal(changed.shareWithholding, "documented-per-share-scope-change");

    const filedShareObservations = [{ issuerId, accession, start: "2019-04-01", end: periodEnd, shares: 40e6,
      source, basis: "basic-equals-diluted" }];
    assert.throws(() => score({ ...policy, reportedSplitBases, filedShareObservations }), /conflicts with the original source/);
    storeFacts(false);
    assert.equal(score({ ...policy, reportedSplitBases }).cashFlowPerFormationShare, null);
    const supplemented = score({ ...policy, reportedSplitBases, filedShareObservations });
    assert.equal(supplemented.cashFlowPerFormationShare, 4);
    assert.deepEqual(supplemented.facts?.dilutedShares?.[0].shareObservation, { source, basis: "basic-equals-diluted" });
    assert.throws(() => score({ ...policy, reportedSplitBases,
      filedShareObservations: [{ ...filedShareObservations[0], source: "https://example.test/wrong-accession" }],
    }), /conflicts with the original source/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
