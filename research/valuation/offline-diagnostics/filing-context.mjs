import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
const [checkout, base, shortlistFile] = process.argv.slice(2);
if (process.argv.length !== 5)
  throw new Error("Usage: node filing-context.mjs checkout base shortlistFile");
import assert from "node:assert/strict";
const { sha256 } = await import(
  pathToFileURL(
    resolve(checkout, "scripts/valuation-research-engine-archive.ts"),
  ).href
);
const { parseOriginalFilings } = await import(
  pathToFileURL(resolve(checkout, "scripts/valuation-research-actuals.ts")).href
);
const { companyFactsAtDecision, reconstructSecFinancials, reportedMonth } =
  await import(
    pathToFileURL(resolve(checkout, "scripts/valuation-research-sec.ts")).href
  );
const { filingAvailableAt } = await import(
  pathToFileURL(resolve(checkout, "scripts/valuation-research-time.ts")).href
);
const selected = JSON.parse(readFileSync(shortlistFile, "utf8")).rows.filter(
  (x) => x.reason === "incomplete-exact-fiscal-history",
);
const roster = JSON.parse(readFileSync(join(base, "roster.json"), "utf8"));
const cases = [];
for (const row of selected) {
  const holding = roster.find((x) => x.securityId === row.securityId);
  const cik = holding.filing.issuerId,
    name = `CIK${cik}.json`,
    prefix = join(base, "formation-financials", name);
  const pin = JSON.parse(readFileSync(prefix + ".pin", "utf8"));
  const cb = gunzipSync(readFileSync(prefix + ".catalog.gz")),
    scoped = readFileSync(prefix + ".facts.gz");
  assert.equal(sha256(cb), pin.catalogSha256);
  assert.equal(sha256(scoped), pin.scopedFactsSha256);
  const decision = { date: "2023-09-29", closeAt: "2023-09-29T20:00:00.000Z" };
  const catalog = parseOriginalFilings(cik, [{ name, bytes: cb }]).filter(
    (f) =>
      f.periodEnd >= "2019-09-01" &&
      filingAvailableAt(
        {
          acceptedAt: f.acceptedAt,
          accession: f.accession,
          publishedAt:
            f.filed > f.acceptedAt.slice(0, 10) ? f.filed : undefined,
        },
        decision,
      ),
  );
  const src = JSON.parse(gunzipSync(scoped).toString());
  const periods = new Map(catalog.map((f) => [f.accession, f.periodEnd]));
  const focuses = new Map();
  for (const taxonomy of Object.values(src.facts))
    for (const tag of Object.values(taxonomy))
      for (const series of Object.values(tag.units))
        for (const fact of series) {
          if (
            !fact.fp ||
            !Number.isInteger(fact.fy) ||
            !/^(FY|Q[123])$/.test(fact.fp) ||
            fact.end !== periods.get(fact.accn)
          )
            continue;
          const choices = focuses.get(fact.accn) ?? new Set();
          choices.add(`${fact.fy}/${fact.fp}`);
          focuses.set(fact.accn, choices);
        }
  const headers = catalog.flatMap((f) => {
    const focus = focuses.get(f.accession);
    if (focus?.size !== 1) return [];
    const [year, fiscalPeriod] = [...focus][0].split("/");
    if ((fiscalPeriod === "FY") !== (f.form === "10-K")) return [];
    return [
      {
        ...f,
        archive: f.source,
        cik,
        name: holding.filing.name,
        fiscalPeriod,
        fiscalYear: Number(year),
        sic: holding.filing.sic,
        publishedAt: f.filed > f.acceptedAt.slice(0, 10) ? f.filed : undefined,
      },
    ];
  });
  const { facts, filings } = companyFactsAtDecision(
    prefix + ".facts.gz",
    cik,
    headers,
    decision,
  );
  const x = reconstructSecFinancials(facts, filings);
  const y = x?.annuals.at(-1);
  let reason = !x
    ? "no-reconstruction"
    : !y
      ? "zero-annuals"
      : x.latest.accession !== holding.filing.accession
        ? "latest-accession-mismatch"
        : y.periodEndDate !== x.latest.periodEnd
          ? "ttm-missing"
          : x.annuals.filter((a) => a.fiscalYear !== "TTM").length < 3
            ? "fewer-than-three-annuals"
            : "unexpected-ready";
  cases.push({
    issuerId: cik,
    reason,
    endByMonth: [
      ...new Set(
        facts
          .filter(
            (f) =>
              f.accession === holding.filing.accession &&
              f.end &&
              reportedMonth(f.end) === holding.filing.periodEnd.slice(0, 7),
          )
          .map((f) => f.tag + ":" + f.end),
      ),
    ].sort(),
    period: holding.filing.periodEnd,
    rawRelevant: [
      ...new Set(
        facts
          .filter(
            (f) =>
              f.accession === holding.filing.accession &&
              [
                "Assets",
                "NetIncomeLoss",
                "StockholdersEquity",
                "RevenueFromContractWithCustomerExcludingAssessedTax",
                "SalesRevenueNet",
                "Revenues",
              ].includes(f.tag),
          )
          .map((f) => f.end),
      ),
    ].sort(),
    targetInHeaders: headers.some(
      (f) => f.accession === holding.filing.accession,
    ),
    retainedTarget: filings.some(
      (f) => f.accession === holding.filing.accession,
    ),
    datesAtTarget: [
      ...new Set(
        facts
          .filter(
            (f) =>
              f.accession === holding.filing.accession &&
              [
                "Assets",
                "NetIncomeLoss",
                "StockholdersEquity",
                "RevenueFromContractWithCustomerExcludingAssessedTax",
                "SalesRevenueNet",
                "Revenues",
              ].includes(f.tag) &&
              f.end?.slice(0, 7) === holding.filing.periodEnd.slice(0, 7),
          )
          .map((f) => f.end),
      ),
    ].sort(),
    targetFocusCount: focuses.get(holding.filing.accession)?.size ?? 0,
    targetFocus: [...(focuses.get(holding.filing.accession) ?? [])],
    targetCatalog: catalog.some(
      (f) => f.accession === holding.filing.accession,
    ),
    headers: headers.length,
    annuals: x?.annuals.filter((a) => a.fiscalYear !== "TTM").length || 0,
    cap: row.cap,
  });
}
const g = Map.groupBy(cases, (x) => x.reason);
console.log(
  JSON.stringify(
    Object.fromEntries(
      [...g].map(([k, v]) => [
        k,
        { count: v.length, estimatedCap: v.reduce((s, x) => s + x.cap, 0) },
      ]),
    ),
    null,
    2,
  ),
);
