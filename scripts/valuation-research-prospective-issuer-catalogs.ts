import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { createResearchEdgarDownload } from "./valuation-research-sec-checkpoints.ts";
import { parseOriginalFilings } from "./valuation-research-actuals.ts";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

type Candidate = { size: "large" | "mid" | "small"; securityId: string; ticker: string | null; cik: string | null;
  exchange: string | null; disposition: string; latest: { accession: string; filed: string } | null };
type Catalog = { cik: string | number; sic?: string; tickers?: string[]; exchanges?: string[] };
type Pin = { source: string; observedAt: string; sha256: string };

const [sources, mode, output] = process.argv.slice(2);
assert.ok(sources && output && (mode === "collect" || mode === "replay"),
  "Supply the private source directory, collect or replay, and a new verified ledger path.");
const intakeBytes = readFileSync(join(sources, "identity-intake.json"));
const intake = JSON.parse(intakeBytes.toString("utf8")) as {
  ledgerSha256: string; observedAt: string; decisionClose: string; fundReportDate?: string;
};
const fundReportMonthStart = intake.fundReportDate ? intake.fundReportDate.slice(0, 8) + "01" : "2026-09-01";
const freshnessField = intake.fundReportDate ? "latestOriginalPeriodAtOrAfterFundReportMonth" : "latestOriginalPeriodAtOrAfterSeptember";
const intakeLedger = readFileSync(join(sources, "equity-ledger.json"));
assert.equal(sha256(intakeLedger), intake.ledgerSha256);
const candidates = (JSON.parse(intakeLedger.toString("utf8")) as Candidate[]).filter(({ disposition }) => disposition === "catalog-candidate");
const issuers = [...new Set(candidates.map(({ cik }) => cik!))].sort();
assert.ok(issuers.length > 0 && issuers.every((cik) => /^\d{10}$/.test(cik)));

const directory = join(sources, "issuer-catalogs");
mkdirSync(directory, { recursive: true });
const download = createResearchEdgarDownload(process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com");
const records = new Map<string, { raw: Buffer; pin: Pin }>();
const errors = new Map<string, string>();
let nextIssuer = 0;
async function collectIssuer(cik: string) {
  const name = `CIK${cik}.json`;
  const endpoint = "/submissions/" + name;
  const expectedSource = "https://data.sec.gov" + endpoint;
  const dataPath = join(directory, name + ".gz");
  const pinPath = join(directory, name + ".pin");
  if (existsSync(pinPath)) {
    const raw = gunzipSync(readFileSync(dataPath));
    const pin = JSON.parse(readFileSync(pinPath, "utf8")) as Pin;
    assert.equal(pin.source, expectedSource, cik);
    assert.equal(pin.sha256, sha256(raw), cik);
    assert.ok(Number.isFinite(Date.parse(pin.observedAt)) && Date.parse(pin.observedAt) < Date.parse(intake.decisionClose));
    records.set(cik, { raw, pin });
    return;
  }
  if (mode !== "collect") return;
  let raw: Buffer;
  try {
    raw = await download(endpoint);
  } catch (error) {
    errors.set(cik, (error as Error).message);
    return;
  }
  assert.equal(String((JSON.parse(raw.toString("utf8")) as Catalog).cik).padStart(10, "0"), cik);
  const pin = { source: expectedSource, observedAt: new Date().toISOString(), sha256: sha256(raw) };
  assert.ok(Date.parse(pin.observedAt) < Date.parse(intake.decisionClose));
  writeFileSync(dataPath, gzipSync(raw));
  writeFileSync(pinPath, JSON.stringify(pin) + "\n", { flag: "wx" });
  records.set(cik, { raw, pin });
}

await Promise.all(Array.from({ length: 10 }, async () => {
  while (nextIssuer < issuers.length) await collectIssuer(issuers[nextIssuer++]);
}));
if (errors.size) console.error(JSON.stringify({ unavailable: errors.size, sample: [...errors.entries()].slice(0, 3) }));
if ([...errors.values()].some((error) => /EDGAR (throttled|denied access)|SEC HTTP (403|429)\b/.test(error))) {
  throw new Error("EDGAR suspended catalog collection. The next preparation attempt can reuse previously archived catalogs.");
}

const symbol = (ticker: string) => ticker.toUpperCase().replaceAll(".", "-");
const verified = candidates.map((row) => {
  const { size, securityId, cik, ticker, latest, exchange } = row;
  assert.ok(cik && ticker && exchange && latest);
  const record = records.get(cik);
  const catalog = record ? JSON.parse(record.raw.toString("utf8")) as Catalog : null;
  const filings = record ? parseOriginalFilings(cik, [{ name: `CIK${cik}.json`, bytes: record.raw }])
    .filter(({ acceptedAt, filed }) => Date.parse(acceptedAt) <= Date.parse(intake.observedAt) &&
      filed <= intake.observedAt.slice(0, 10))
    .sort((left, right) => right.periodEnd.localeCompare(left.periodEnd) || right.acceptedAt.localeCompare(left.acceptedAt)) : [];
  const annuals = [...new Set(filings.filter(({ form }) => form === "10-K").map(({ periodEnd }) => periodEnd))]
    .filter((end) => Date.parse(intake.observedAt) - Date.parse(end) <= 1_460 * 86_400_000);
  const latestPublic = filings[0] ?? null;
  const indexEntry = filings.find(({ accession, filed }) => accession === latest.accession && filed === latest.filed) ?? null;
  const listed = catalog?.tickers?.length === catalog?.exchanges?.length && catalog?.tickers?.some((name, index) =>
    symbol(name) === symbol(ticker) && catalog.exchanges?.[index]?.toUpperCase() === exchange);
  const sic = catalog?.sic && /^\d{4}$/.test(catalog.sic) ? Number(catalog.sic) : null;
  const preliminaryRoute = sic ? classifyDatedValuationBusiness({ sector: "", sic }).route : null;
  let disposition = "operating-history-candidate";
  if (!record) disposition = "catalog-unavailable";
  else if (!listed) disposition = "listed-class-needs-cover-check";
  else if (!indexEntry || !latestPublic) disposition = "index-entry-timestamp-not-corroborated";
  else if (annuals.length < 3) disposition = "fewer-than-three-recent-annual-filings";
  else if (preliminaryRoute !== "operating") disposition = "other-or-unresolved-preliminary-route";
  return {
    size, securityId, ticker, cik, exchange, disposition, catalog: record?.pin ?? null,
    latestPublic, indexEntry, annualPeriods: annuals, sic, preliminaryRoute,
  };
});
const data = Buffer.from(JSON.stringify(verified, null, 2) + "\n");
writeFileSync(output, data, { flag: "wx" });
console.log(JSON.stringify({
  schemaVersion: 1, observedThrough: intake.observedAt,
  scope: "Prospective preparation using original EDGAR catalogs before the registered decision.",
  intakeSha256: sha256(intakeBytes), inputLedgerSha256: intake.ledgerSha256, outputLedgerSha256: sha256(data),
  requestedIssuers: issuers.length, archivedCatalogs: records.size,
  summaries: Object.fromEntries([...Map.groupBy(verified, ({ size }) => size)].map(([size, rows]) => {
    const ready = rows.filter(({ disposition }) => disposition === "operating-history-candidate");
    return [size, {
      issuedClassCandidates: rows.length, preliminaryOperatingHistoryIssuers: new Set(ready.map(({ cik }) => cik)).size,
      [freshnessField]: rows.filter(({ latestPublic }) => (latestPublic?.periodEnd ?? "") >= fundReportMonthStart).length,
      disposition: Object.fromEntries([...Map.groupBy(rows, ({ disposition }) => disposition)]
        .sort(([a], [b]) => a.localeCompare(b)).map(([status, items]) => [status, items.length])),
    }];
  })),
  limit: "Filing catalogs establish timestamps and report periods. SIC and exchange metadata are screening evidence. Exact original facts, share basis and closing prices still govern forecasts.",
}, null, 2));
