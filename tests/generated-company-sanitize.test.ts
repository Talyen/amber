import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizeGeneratedCompany } from "../src/data/generated-company-sanitize.ts";

test("generated company snapshots restore absent optional fields without changing financial values", () => {
  const legacy = {
    ticker: "GSK",
    marketCap: 100000,
    quarterlyFinancials: "$undefined",
    valuationInputs: { valuationShares: 2000, earningsShares: "$undefined", reportedFfo: "$undefined" },
    businessFacts: { reitTaxStatus: "$undefined", other: null },
    annuals: [{ dilutedShares: 2000, fiscalYear: "FY25" }],
  };
  const clean = sanitizeGeneratedCompany(legacy);
  assert.deepEqual(clean, {
    ticker: "GSK",
    marketCap: 100000,
    valuationInputs: { valuationShares: 2000 },
    businessFacts: { other: null },
    annuals: [{ dilutedShares: 2000, fiscalYear: "FY25" }],
  });
  assert.equal(legacy.quarterlyFinancials, "$undefined");
  assert.deepEqual(sanitizeGeneratedCompany(clean), clean);
});
