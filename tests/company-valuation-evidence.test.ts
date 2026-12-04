import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { companyValuationEvidence } from "../src/lib/valuation-evidence.ts";
import { officialValuation } from "../src/lib/official-valuation.ts";
import { getRefreshedOperatingCompanyShadowLookup } from "../src/lib/operating-valuation/company-shadow.ts";

test("published Anthropic scenarios match the original research and require both identifiers", () => {
  const official = officialValuation("ANT", "2130357");
  const research = companyValuationEvidence("ANT", "2130357", official).researchValuation!;
  const model = JSON.parse(readFileSync("research/valuation/anthropic-compute.json", "utf8"));
  assert.equal(official.status, "unavailable");
  for (const s of research.scenarios) {
    const original = model.scenarios[s.name];
    assert.equal(s.fairValue, original.current_per_share);
    assert.equal(s.target, original.five_year_per_share);
    assert.equal(s.yearFiveRevenueUsdBillions, original.annuals[4].revenue);
  }
  assert.equal(companyValuationEvidence("ANT", "1", official).researchValuation, undefined);
});
test("operating sensitivities appear only with the matching published valuation", () => {
  const lookup = getRefreshedOperatingCompanyShadowLookup();
  const official = officialValuation("TSM", "1046179", lookup("TSM", "1046179"));
  assert.ok(official.status === "valued");
  const data = companyValuationEvidence("TSM", "1046179", official);
  assert.equal(data.valuationSensitivity?.effects.length, 4);
  assert.equal(data.researchValuation, undefined);
  assert.equal(companyValuationEvidence("TSM", "1046179", { ...official, valuationDate: "2026-12-03" }).valuationSensitivity, undefined);
});
