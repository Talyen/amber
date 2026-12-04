import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
const [checkout, base, shortlistFile, ledgerFile, outputFile] =
  process.argv.slice(2);
if (process.argv.length !== 7)
  throw new Error(
    "Usage: node split-invariance.mjs checkout base shortlistFile ledgerFile outputFile",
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
const { datedResearchBusinessFacts } = await import(
  pathToFileURL(resolve(checkout, "scripts/valuation-research-sec.ts")).href
);
const { evaluateValuationSnapshot } = await import(
  pathToFileURL(resolve(checkout, "src/lib/finance.ts")).href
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
  let invariant = false,
    inputs = null,
    latestShareAfter = false,
    route = null;
  if (
    x &&
    x.annuals.length > 0 &&
    x.latest.accession === holding.filing.accession
  ) {
    const latest = x.annuals.at(-1);
    const filing = catalog.find((f) => f.accession === x.latest.accession);
    const diluted = latest.evidence?.dilutedShares ?? [];
    latestShareAfter =
      diluted.length > 0 &&
      diluted.every(
        (z) => z.end && z.end > last && z.filedAt.slice(0, 10) < "2023-09-29",
      );
    const bs = datedResearchBusinessFacts(x);
    inputs = {
      annuals: x.annuals,
      filing: { ...x.latest, source: filing.source },
      businessFacts: bs,
    };
    const original = JSON.parse(ledger.toString()).find(
      (q) => q.securityId === row.securityId,
    );
    const price = Number(original.quote?.close);
    if (Number.isFinite(price) && price > 0) {
      const snapshot = {
        ticker: row.ticker,
        cik,
        exchange: original.exchange,
        sector: "",
        sic: x.latest.sic,
        businessFacts: bs,
        price,
        priceAsOf: "2023-09-29",
        marketCap: (row.cap ?? 0) / 1e6,
        cashAndEquiv: latest.cashAndEquiv ?? 0,
        totalDebt: latest.totalDebt ?? 0,
        annuals: x.annuals,
        lastFiling: {
          type: x.latest.form,
          date: x.latest.filed,
          periodEnd: x.latest.periodEnd,
          accessionNumber: x.latest.accession,
        },
      };
      const baseModel = evaluateValuationSnapshot(
        snapshot,
        Date.parse(decision.closeAt),
        "dated",
      );
      route = baseModel.route;
      invariant = [0.001, 0.25, 17, 100000].every((factor) => {
        const perturbed = {
          ...snapshot,
          annuals: snapshot.annuals.map((a, i) =>
            i === snapshot.annuals.length - 1
              ? a
              : { ...a, dilutedShares: a.dilutedShares * (i + 2) * factor },
          ),
        };
        const perturbedModel = evaluateValuationSnapshot(
          perturbed,
          Date.parse(decision.closeAt),
          "dated",
        );
        return JSON.stringify(baseModel) === JSON.stringify(perturbedModel);
      });
    }
  }
  cases.push({
    securityId: row.securityId,
    ticker: row.ticker,
    firstSplitLead: first,
    lastSplitLead: last,
    estimatedCap: row.cap ?? null,
    years,
    eligibleYears: years.filter((a) => a.allAfter).length,
    optimisticYears: years.filter((a) => a.allAfterEarliest).length,
    latestShareAfter,
    invariant,
    route,
    inputs,
  });
}
writeFileSync(
  outputFile,
  JSON.stringify(
    { scope: "formation-only, split lead unverified", cases },
    null,
    2,
  ) + "\n",
);
console.log(
  JSON.stringify(
    cases.map((x) => ({
      ticker: x.ticker,
      estimatedCap: x.estimatedCap,
      latestShareAfter: x.latestShareAfter,
      invariant: x.invariant,
      route: x.route,
    })),
    null,
    2,
  ),
);
