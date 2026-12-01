import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseOriginalFilings } from "./valuation-research-actuals.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth, type PortfolioSelection } from "./valuation-research-portfolio.ts";
import { midrank } from "./valuation-research-profitability.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";
import { filingAvailableAt, isDate, type ExchangeSession } from "./valuation-research-time.ts";

type Catalog = { filings: { recent: { form: string[]; reportDate: string[]; filingDate: string[]; acceptanceDateTime: string[] } } };
export type ProfitabilityBasis =
  | { status: "no-eligible-original-annual" | "incomplete-filed-profitability" | "missing-profitability-facts" }
  | { status: "paired"; candidate: number; proxy: number; accession: string; fiscalEnd: string; acceptedAt: string;
      catalogSha256: string; companyFactsSha256: string; scopedFactsSha256: string };
export type ProfitabilityForecast = ForecastRow & { profitabilityBasis?: ProfitabilityBasis };
type ProfitabilityRankInput = Pick<ProfitabilityForecast, "securityId" | "issuerId" | "size" | "profitabilityBasis"> & {
  incumbent: Pick<ForecastRow["incumbent"], "route" | "fairValueUpsidePct" | "rankShareholderIrrPct">;
  controls: Pick<NonNullable<ForecastRow["controls"]>, "returnPct"> | null;
};
export const profitabilityRegistration = "prospective-public-profitability-ranking-registration.json";
const firstDecision = "2026-12-31";
const dayMs = 86_400_000;
const digest = /^[a-f0-9]{64}$/;

export function publicProfitabilityPolicy(decision: ExchangeSession) {
  if (decision.date < firstDecision) return undefined;
  const bytes = readFileSync("research/valuation/" + profitabilityRegistration);
  const policy = JSON.parse(bytes.toString("utf8"));
  assert.equal(policy.schemaVersion, 1);
  assert.equal(policy.firstDecision, firstDecision);
  assert.equal(policy.minimumDistinctIssuers, 50);
  assert.ok(Date.parse(policy.registeredAt) < Date.parse(decision.closeAt));
  return { sha256: sha256(bytes), minimum: policy.minimumDistinctIssuers as number };
}

export function verifyPublicProfitabilityPin(decision: ExchangeSession,
  frozen: Readonly<Record<string, string>> | undefined, receipt: Readonly<Record<string, string>> | undefined) {
  const policy = publicProfitabilityPolicy(decision);
  assert.equal(frozen?.[profitabilityRegistration], policy?.sha256);
  assert.equal(receipt?.[profitabilityRegistration], policy?.sha256);
  return policy;
}

export function publicProfitabilityAnnual(bytes: Buffer, issuer: string, decision: ExchangeSession) {
  const available = (acceptedAt: string, filed: string, accession: string) =>
    filingAvailableAt({ accession, acceptedAt, publishedAt: filed > acceptedAt.slice(0, 10) ? filed : undefined }, decision);
  const annual = parseOriginalFilings(issuer, [{ name: `CIK${issuer}.json`, bytes }]).filter((filing) => {
    const age = (Date.parse(decision.date) - Date.parse(filing.periodEnd)) / dayMs;
    return filing.form === "10-K" && age >= 0 && age <= 470 && available(filing.acceptedAt, filing.filed, filing.accession);
  }).sort((a, b) => b.periodEnd.localeCompare(a.periodEnd) || a.acceptedAt.localeCompare(b.acceptedAt))[0];
  if (!annual) return null;
  const { filings: { recent } } = JSON.parse(bytes.toString("utf8")) as Catalog;
  if (recent.form.some((form, index) => form === "10-K/A" && recent.reportDate[index] === annual.periodEnd &&
      available(recent.acceptanceDateTime[index], recent.filingDate[index], annual.accession))) return null;
  return annual;
}

export function publicProfitabilityEligible(rows: readonly ProfitabilityRankInput[]) {
  return rows.flatMap(({ securityId, issuerId, size, incumbent, controls, profitabilityBasis }) =>
    issuerId && incumbent.route === "operating" && incumbent.fairValueUpsidePct != null &&
      incumbent.rankShareholderIrrPct != null && controls?.returnPct != null &&
      [incumbent.fairValueUpsidePct, incumbent.rankShareholderIrrPct, controls.returnPct].every(Number.isFinite)
      ? [{ securityId, issuerId, size, gap: incumbent.fairValueUpsidePct,
        irr: incumbent.rankShareholderIrrPct, cashYield: controls.returnPct, profitabilityBasis }] : []);
}

function summarize(rows: ReturnType<typeof publicProfitabilityEligible>, minimum: number) {
  const paired = rows.flatMap(({ profitabilityBasis, ...row }) =>
    profitabilityBasis?.status === "paired" ? [{ ...row, candidate: profitabilityBasis.candidate, proxy: profitabilityBasis.proxy }] : []);
  const distinct = (items: readonly { issuerId: string }[]) => new Set(items.map(({ issuerId }) => issuerId)).size;
  return { paired, report: {
    eligibleSecurities: rows.length, eligibleIssuers: distinct(rows), pairedSecurities: paired.length,
    pairedIssuers: distinct(paired), meetsIssuerFloor: distinct(paired) >= minimum,
    statusCounts: Object.fromEntries([...Map.groupBy(rows, ({ profitabilityBasis }) =>
      profitabilityBasis?.status ?? "missing-profitability-facts")].sort(([a], [b]) => a.localeCompare(b))
      .map(([status, securities]) => [status, securities.length])),
  } };
}

export function publicProfitabilityFormation(rows: readonly ProfitabilityRankInput[], decision: ExchangeSession, minimum: number) {
  const eligible = publicProfitabilityEligible(rows);
  assert.equal(new Set(eligible.map(({ securityId }) => securityId)).size, eligible.length);
  for (const { profitabilityBasis: basis } of eligible) {
    if (basis?.status !== "paired") continue;
    assert.ok(/^\d{10}-\d{2}-\d{6}$/.test(basis.accession) && isDate(basis.fiscalEnd) && basis.fiscalEnd <= decision.date &&
      Date.parse(basis.acceptedAt) < Date.parse(decision.closeAt) && [basis.candidate, basis.proxy].every(Number.isFinite) &&
      [basis.catalogSha256, basis.companyFactsSha256, basis.scopedFactsSha256].every((pin) => digest.test(pin)));
  }
  const { paired, report } = summarize(eligible, minimum);
  const coverage = Object.fromEntries([["pooled", report], ...["large", "mid", "small", "unclassified"].map((size) =>
    [size, summarize(eligible.filter((row) => (row.size ?? "unclassified") === size), minimum).report])]);
  const portfolios: Record<string, PortfolioSelection> = {};
  const comparisons: Record<string, { candidate: string; reference: string; research: { group: string; target: string } }> = {};
  if (report.meetsIssuerFloor) {
    const prefix = "pooled-profitability-";
    const candidate = prefix + "blend";
    const gapRanks = midrank(paired, ({ gap }) => gap);
    const pick = (score: (row: typeof paired[number]) => number) =>
      selectTopFifth(paired.map((row) => ({ securityId: row.securityId, issuerId: row.issuerId, score: score(row) })), minimum);
    const blend = (field: "candidate" | "proxy") => {
      const ranks = midrank(paired, (row) => row[field]);
      return pick(({ securityId }) => (gapRanks.get(securityId)! + ranks.get(securityId)!) / 2);
    };
    portfolios[candidate] = blend("candidate");
    const eligibleOrders = portfolios[candidate].eligible;
    const equal = { eligible: eligibleOrders, issuerCount: report.pairedIssuers, intended: eligibleOrders.map(({ securityId }) =>
      ({ securityId, weight: 1 / eligibleOrders.length })) };
    for (const [name, selection] of Object.entries({ "cash-roa-blend": blend("proxy"), "fair-value-gap": pick(({ gap }) => gap),
      "shareholder-irr": pick(({ irr }) => irr), "cash-yield": pick(({ cashYield }) => cashYield), "eligible-equal-weight": equal })) {
      const reference = prefix + name;
      portfolios[reference] = selection;
      comparisons[`profitability-minus-${name}`] = { candidate, reference, research: { group: "pooled-profitability", target: `profitability-minus-${name}` } };
    }
  }
  return { coverage, portfolios, comparisons };
}

export type PublicProfitabilityFormation = ReturnType<typeof publicProfitabilityFormation>;
export function verifiedPublicProfitabilityFormation(rows: readonly ProfitabilityRankInput[], decision: ExchangeSession,
  policy: ReturnType<typeof publicProfitabilityPolicy>, stored: PublicProfitabilityFormation | undefined) {
  const calculated = policy ? publicProfitabilityFormation(rows, decision, policy.minimum) : undefined;
  assert.deepEqual(stored, calculated, "The pooled profitability portfolios and coverage must reproduce from their frozen inputs.");
  return calculated;
}
