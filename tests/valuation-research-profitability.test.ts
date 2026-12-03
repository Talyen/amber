import assert from "node:assert/strict";
import { test } from "node:test";
import { filedProfitability } from "../scripts/valuation-research-profitability.ts";
import { publicProfitabilityFormation, verifiedPublicProfitabilityFormation } from "../scripts/valuation-research-public-profitability.ts";

const accession = "0000001234-20-000010";
const end = "2020-02-01";
const previous = "2019-02-02";
const start = "2019-02-03";
const duration = (val: number) => ({ units: { USD: [{ accn: accession, start, end, val }] } });
const balances = (before: number, after: number) => ({ units: { USD: [
  { accn: accession, end: previous, val: before },
  { accn: accession, end, val: after },
] } });

test("compares the two filed operating profitability numerators on a shared opening asset base", () => {
  const held = {
    Revenues: duration(100),
    CostOfGoodsAndServicesSold: duration(60),
    SellingAndMarketingExpense: duration(6),
    GeneralAndAdministrativeExpense: duration(4),
    Assets: balances(200, 210),
    AccountsReceivableNetCurrent: balances(10, 13),
    InventoryNet: balances(10, 12),
    PrepaidExpenseCurrent: balances(4, 5),
    AccountsPayableCurrent: balances(10, 14),
    AccruedLiabilitiesCurrent: balances(4, 7),
    ContractWithCustomerLiabilityCurrent: balances(3, 2),
    ContractWithCustomerLiabilityNoncurrent: balances(4, 5),
    IncreaseDecreaseInAccountsReceivable: duration(-2),
    IncreaseDecreaseInInventories: duration(4),
    IncreaseDecreaseInAccountsPayableAndAccruedLiabilities: duration(8),
    NetCashProvidedByUsedInOperatingActivities: duration(36),
    PaymentsToAcquirePropertyPlantAndEquipment: duration(8),
    ShareBasedCompensation: duration(3),
  };
  const complete = filedProfitability(held, accession, end);
  assert.equal(complete.candidate, 31 / 200);
  assert.equal(complete.cashStatementCandidate, 36 / 200);
  assert.equal(complete.operatingCashProxy, 36 / 200);
  assert.equal(complete.ownerCashProxy, 25 / 200);
  assert.deepEqual(complete.missing, []);

  const changed = filedProfitability({
    ...held,
    PrepaidExpenseCurrent: { units: { USD: [{ accn: "another-filing", end: previous, val: 4 },
      { accn: accession, end, val: 5 }] } },
    IncreaseDecreaseInInventories: { units: { USD: [{ accn: accession, start: "2019-02-10", end, val: 4 }] } },
    ContractWithCustomerLiabilityNoncurrent: { units: { USD: [...balances(4, 5).units.USD, { accn: accession, end, val: 9 }] } },
  }, accession, end);
  assert.equal(changed.candidate, null);
  assert.equal(changed.cashStatementCandidate, null);
  assert.equal(changed.ownerCashProxy, 25 / 200);
  assert.deepEqual(changed.missing, ["prepaids", "deferredRevenue"]);
});

test("the pooled profitability portfolios share one issuer roster and preserve boundary ties", () => {
  const decision = { date: "2026-12-31", closeAt: "2026-12-31T21:00:00Z" };
  const rows = Array.from({ length: 50 }, (_, index) => ({
    securityId: `security-${index}`, issuerId: String(index + 1).padStart(10, "0"), size: index < 14 ? "small" : "mid",
    incumbent: { route: "operating", fairValueUpsidePct: 15, rankShareholderIrrPct: 0.06 + index / 1000 },
    controls: { returnPct: 0.2 - index / 1000 },
    profitabilityBasis: { status: "paired", candidate: index < 13 ? 0.2 : 0.1, proxy: index < 25 ? 0.1 : 0.2,
      accession: "0000001234-26-000001", fiscalEnd: "2025-12-31", acceptedAt: "2026-02-12T20:00:00Z",
      catalogSha256: "1".repeat(64), companyFactsSha256: "2".repeat(64), scopedFactsSha256: "3".repeat(64) },
  } as const));
  const minimum = 50;
  const belowFloor = publicProfitabilityFormation([...rows.slice(0, 49), { ...rows[0], securityId: "other-class" }], decision, minimum);
  assert.equal(belowFloor.coverage.pooled.pairedSecurities, 50);
  assert.equal(belowFloor.coverage.pooled.pairedIssuers, 49);
  assert.deepEqual(belowFloor.portfolios, {});
  const formed = publicProfitabilityFormation(rows, decision, minimum);
  assert.equal(formed.coverage.pooled.pairedIssuers, 50);
  assert.equal(Object.keys(formed.portfolios).length, 6);
  assert.equal(Object.keys(formed.comparisons).length, 5);
  assert.equal(formed.coverage.small.pairedIssuers, 14);
  for (const portfolio of Object.values(formed.portfolios)) assert.equal(portfolio.eligible.length, 50);
  assert.equal(formed.portfolios["pooled-profitability-blend"].intended.length, 13);
  assert.ok(formed.portfolios["pooled-profitability-blend"].intended.every(({ weight }) => weight === 1 / 13));
  assert.equal(formed.portfolios["pooled-profitability-eligible-equal-weight"].intended.length, 50);
  const changed = structuredClone(formed);
  changed.portfolios["pooled-profitability-cash-yield"].intended[0].weight *= 2;
  assert.throws(() => verifiedPublicProfitabilityFormation(rows, decision, { sha256: "", minimum }, changed),
    /portfolios and coverage must reproduce/);
});
