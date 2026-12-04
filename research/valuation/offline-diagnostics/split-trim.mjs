import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
const [checkout, base, shortlistFile, ledgerFile, outputFile] =
  process.argv.slice(2);
if (process.argv.length !== 7)
  throw new Error(
    "Usage: node split-trim.mjs checkout base shortlistFile ledgerFile outputFile",
  );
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

const roster = JSON.parse(readFileSync(join(base, "roster.json"), "utf8"));
const ledger = readFileSync(ledgerFile);
assert.equal(
  sha256(ledger),
  "07867a444b31641a3ac1aff61623929717b8458dab6ac63219abf04e1576d39e",
);
const shortlist = JSON.parse(readFileSync(shortlistFile, "utf8")).rows;
const reportRaw = readFileSync(join(base, "financial-report.json"));
assert.equal(
  sha256(reportRaw),
  "6229ad06ce6f12bdf35c2be9c24ee6a394a78822095eb0f062fc0642875f9caa",
);
const report = JSON.parse(reportRaw.toString());
const events = readdirSync(join(base, "all-candidate-market"))
  .filter((x) => /^splits-[0-9]+\.json$/.test(x))
  .flatMap((name) => {
    const buf = readFileSync(join(base, "all-candidate-market", name));
    assert.equal(sha256(buf), report.marketPins[name]);
    const body = JSON.parse(buf.toString());
    assert.equal(body.query_execution_status, "Success");
    return body.rows;
  });
const selected = JSON.parse(ledger.toString())
  .filter((x) => x.evidence.status === "split-in-formation-share-history")
  .map((x) => ({
    ...x,
    ...shortlist.find((y) => y.securityId === x.securityId),
    securityId: x.securityId,
    ticker: x.ticker,
  }));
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
    "fiscal-date-v2",
  );
  const x = reconstructSecFinancials(facts, filings);
  const matchedEvents = events
    .filter((e) => e.act_symbol === row.ticker && e.ex_date <= "2023-09-29")
    .sort((a, b) => a.ex_date.localeCompare(b.ex_date));
  assert.ok(matchedEvents.length, "Expected retained split lead");
  const last = matchedEvents.at(-1).ex_date,
    first = matchedEvents[0].ex_date;
  const years = (x?.annuals ?? [])
    .filter((a) => a.fiscalYear !== "TTM")
    .map((a) => {
      const need = [
        "revenue",
        "operatingCashFlow",
        "capex",
        "sbc",
        "dilutedShares",
      ];
      const entries = need.flatMap((k) => a.evidence?.[k] ?? []);
      let hasEach = need.every((k) => (a.evidence?.[k] ?? []).length > 0);
      const starts = entries
        .map((q) => q.start)
        .filter(Boolean)
        .sort();
      return {
        periodEnd: a.periodEndDate,
        start: starts[0] ?? null,
        allAfter:
          hasEach && starts.length === entries.length && starts[0] > last,
        allAfterEarliest:
          hasEach && starts.length === entries.length && starts[0] > first,
      };
    });
  cases.push({
    securityId: row.securityId,
    ticker: row.ticker,
    firstSplitLead: first,
    lastSplitLead: last,
    estimatedCap: row.cap ?? null,
    years,
    eligibleYears: years.filter((a) => a.allAfter).length,
    optimisticYears: years.filter((a) => a.allAfterEarliest).length,
  });
}
writeFileSync(
  outputFile,
  JSON.stringify(
    {
      scope:
        "formation-only, last market-source split lead, not verified event",
      cases,
    },
    null,
    2,
  ) + "\n",
);
console.log(
  JSON.stringify(
    cases.map((x) => ({
      ticker: x.ticker,
      firstSplitLead: x.firstSplitLead,
      lastSplitLead: x.lastSplitLead,
      estimatedCap: x.estimatedCap,
      eligibleYears: x.eligibleYears,
      optimisticYears: x.optimisticYears,
    })),
    null,
    2,
  ),
);
