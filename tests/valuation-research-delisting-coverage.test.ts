import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildHostedHoldingCoverage } from "../scripts/valuation-research-hosted-holding-coverage.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import type { HoldingSourceRoster } from "../scripts/valuation-research-public-holding-sources.ts";
import type { DelistingLead } from "../scripts/valuation-research-delisting-store.ts";

test("Form 25 remains an issuer-level review lead weighted by frozen portfolios", () => {
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const quarter = prospectiveQuarter(calendar, "2026q4");
  const roster: HoldingSourceRoster = { scope: { quarter: quarter.id, decision: quarter.decision, entry: quarter.entry },
    selected: ["a", "b", "c"].map((securityId, index) => ({ securityId, issuerId: index < 2 ? "0001234567" : null,
      ticker: `TEST${index}`, exchange: "NYSE", size: "mid", classId: null })),
    portfolios: { candidate: { intended: [{ securityId: "a", weight: 0.6 }, { securityId: "b", weight: 0.2 }, { securityId: "c", weight: 0.2 }] },
      reference: { intended: [{ securityId: "a", weight: 0.1 }, { securityId: "c", weight: 0.9 }] } },
    decisionSha256: "a".repeat(64), entrySha256: "b".repeat(64), entryAttemptSha256: ["b".repeat(64)], portfolioSecurities: 3,
    entryStatuses: { a: "filled", b: "verified-unfilled", c: "filled" } };
  const lead: DelistingLead = { issuerId: "0001234567", issuerName: "Example", filedDate: "2027-01-05", form: "25-NSE",
    filingUrl: "https://www.sec.gov/Archives/edgar/data/1234567/0001354457-20-000123.txt", indexDate: "2027-01-05",
    sourceSha256: "f".repeat(64), recordedAt: "2027-01-06T10:00:00.000Z", sourceVerifiedAt: "2027-01-06T10:00:00.000Z",
    evidence: "replayed-original-index" };
  const result = buildHostedHoldingCoverage(roster, [], calendar, "2027-01-07", Date.parse("2027-01-08T00:00:00Z"),
    { leads: [lead, { ...lead, filedDate: "2026-12-29" }, { ...lead, filedDate: "2027-01-08" }], archivedIndexRows: 2, originalIndexRows: 1 });
  assert.equal(result.rows[0].delistingNotices.length, 2);
  assert.equal(result.rows[1].delistingNotices.length, 2); // Matching issuer is not proof about either class.
  assert.equal(result.portfolios.candidate.delistingNoticeLeadWeight, 0.6);
  assert.equal(result.portfolios.reference.delistingNoticeLeadWeight, 0.1);
  assert.ok(result.queue.find(({ securityId }) => securityId === "a")?.issues.includes("delistingNoticeLead"));
  assert.ok(!result.queue.find(({ securityId }) => securityId === "b")); // Verified unfilled remains unowned.
  assert.equal(result.rows[0].delistingNotices[0].evidence, "replayed-original-index");
  assert.equal(result.delistingIndexCoverage.originalIndexRows, 1);
  assert.equal(result.delistingIndexCoverage.securitiesWithoutIssuerCik, 1);
  assert.equal(result.portfolios.candidate.delistingIdentityMissingWeight, 0.2);
  assert.ok(result.queue.find(({ securityId }) => securityId === "c")?.issues.includes("delistingIdentityMissing"));
  assert.equal(result.rows[0].delistingNotices[0].filingUrl, lead.filingUrl);
});
