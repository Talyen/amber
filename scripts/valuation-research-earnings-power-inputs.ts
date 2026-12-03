import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readDevelopmentPriceWindows } from "./valuation-research-fair-value-growth-screen.ts";
import { readQualifiedThreeYear } from "./valuation-research-fair-value-window-score.ts";
import { filingAvailableAt, type PublicFiling } from "./valuation-research-time.ts";

type Filing = PublicFiling & { filed: string; periodEnd: string; form: "10-Q" | "10-K" | "10-Q/A" | "10-K/A" };
type RosterRow = { issuerId: string; ticker: string; securityId: string; formationClose: number; marketCap: number };
type Year = { roster: RosterRow[]; formation: string };
const [earlier, june, later, mega, archive, ...extra] = process.argv.slice(2);
assert.ok(earlier && june && later && mega && archive && !extra.length,
  "Supply the restored early price windows, June 2022 inputs, September 2023 inputs, mega-cap inputs, and original formation archive.");
const checked = (file: string | URL, digest?: string) => {
  const bytes = readFileSync(file);
  if (digest) assert.equal(sha256(bytes), digest, String(file));
  return bytes;
};
const research = (name: string) => new URL("../research/valuation/" + name, import.meta.url);
function parse<T>(file: string | URL, digest?: string) {
  return JSON.parse(checked(file, digest).toString()) as T;
}

const registry = parse<{ cohorts: Record<string, { forecastSha256: string }> }>(research("fair-value-profit-share-registration.json"));
const earlierWindows = readDevelopmentPriceWindows(["june-forecast.json", "actions", "2020q3-forecast.json", "2020q3-marks.json",
  "2021q1-forecast.json", "2021q1-marks.json", "objects"].map((name) => join(earlier, name)));
const marks = join(june, "marks.json");
const juneWindow = readQualifiedThreeYear(join(june, "forecast.json"), join(june, "actions"), marks,
  sha256(checked(marks)), join(june, "market"), true);
type EarlyEvidence = { securityId: string; latest: Filing & { cik: string } };
const capFloor = 100_000_000_000;
function formationRows(path: string, pin: string, filings: Map<string, Filing>, previous: Map<string, number | null>) {
  const { formation, roster } = parse<Year>(path, pin);
  const date = formation.slice(0, 10);
  return roster.filter(({ marketCap }) => marketCap >= capFloor).map((row) => {
    const filing = filings.get(row.securityId);
    assert.ok(filing && filing.periodEnd < date && filing.filed <= date &&
      filingAvailableAt(filing, { date, closeAt: date + "T20:00:00.000Z" }), row.ticker);
    // A missing price stays in the roster for formation-time centering.
    return { ...row, filing, observed: previous.get(row.issuerId) ?? null };
  });
}
const previousValues = (observations: (typeof earlierWindows)[number]["observations"], horizon: 3 | 5) =>
  new Map(observations.map((row) => [row.issuerId,
    row.incumbent[horizon] != null && row.candidate[horizon] != null ? row.observed[horizon] ?? null : null]));
const windows = (["2020q2", "2020q3", "2021q1"] as const).map((key, index) => {
  const path = join(archive, "operating-size-horizons-" + key, "SPY-freeze");
  const spec = parse<{ formations: { SPY: { manifestSha256: string } } }>(research("operating-size-horizons-" + key + "-freeze.json"));
  const manifest = parse<{ evidenceSha256: string }>(join(path, "manifest.json"), spec.formations.SPY.manifestSha256);
  const rows = checked(join(path, "evidence.jsonl"), manifest.evidenceSha256).toString().trim().split("\n")
    .map((line) => JSON.parse(line) as EarlyEvidence);
  const window = earlierWindows[index];
  assert.ok(window.horizon === 3 || window.horizon === 5);
  const file = join(earlier, index === 0 ? "june-forecast.json" : key + "-forecast.json");
  return { formation: window.formation, through: window.through, horizon: window.horizon,
    roster: formationRows(file, registry.cohorts[key].forecastSha256, new Map(rows.map(({ securityId, latest }) => [securityId, latest])),
      previousValues(window.observations, window.horizon)) };
});

const receipt = parse<{ ledgerSha256: string }>(join(june, "formation", "financial-receipt.json"));
const prior = parse<{ securityId: string; selectedFiling?: Filing }[]>(join(june, "formation", "financial-ledger.json"), receipt.ledgerSha256);
windows.push({ formation: juneWindow.formation, through: juneWindow.through, horizon: 3, roster: formationRows(
  join(june, "forecast.json"), juneWindow.forecastSha256, new Map(prior.flatMap(({ securityId, selectedFiling }) =>
    selectedFiling ? [[securityId, selectedFiling]] : [])), previousValues(juneWindow.observations, 3)) });

const laterFreeze = parse<{ forecastSha256: string }>(research("fair-value-september-2023-price-freeze.json"));
const extension = parse<{ financialLedgerSha256: string; splitInputsSha256: string }>(research("fair-value-september-2023-price-extension-registration.json"));
const inputSpans = parse<{ securityId: string; evidence: { inputs?: { filing: Filing } } }[]>(
  join(later, "formation", "financial-ledger.json"), extension.financialLedgerSha256);
const extras = parse<{ cases: { securityId: string; inputs: { filing: Filing } }[] }>(
  join(later, "formation", "split-inputs.json"), extension.splitInputsSha256);
const megaFreeze = parse<{ objects: { "megacap-forecasts.json": string } }>(research("fair-value-megacap-formation-freeze.json"));
const megaRoster = parse<{ cases: RosterRow[] }>(join(mega, "megacap-forecasts.json"), megaFreeze.objects["megacap-forecasts.json"]).cases;
const megaPinned = parse<{ companies: { cik: string; forms: { mode: string; period: string; accession: string }[] }[]; sources: Record<string, string> }>(
  research("fair-value-megacap-formation-registration.json"));
const megaRows = megaRoster.map((row) => {
  const company = megaPinned.companies.find(({ cik }) => cik === row.issuerId)!;
  const latest = company.forms.find(({ mode }) => mode === "quarter")!;
  const file = row.ticker === "NVDA" ? "CIK0001045810.json" : "CIK0001652044-submissions-001.json";
  type Catalog = Record<"accessionNumber" | "filingDate" | "acceptanceDateTime", string[]>;
  const packet = parse<Catalog | { filings: { recent: Catalog } }>(join(mega, file), megaPinned.sources[file]);
  const catalog = "filings" in packet ? packet.filings.recent : packet;
  const index = catalog.accessionNumber.indexOf(latest.accession);
  assert.ok(index >= 0);
  const filing = { accession: latest.accession, acceptedAt: catalog.acceptanceDateTime[index], filed: catalog.filingDate[index],
    periodEnd: latest.period, form: "10-Q" as const };
  assert.ok(filing.filed < "2023-09-29" && filingAvailableAt(filing, { date: "2023-09-29", closeAt: "2023-09-29T20:00:00.000Z" }));
  return { issuerId: row.issuerId, ticker: row.ticker, securityId: row.securityId, marketCap: row.marketCap,
    formationClose: row.formationClose, filing, observed: null };
});
const laterRows = formationRows(join(later, "forecast.json"), laterFreeze.forecastSha256, new Map([
  ...inputSpans.flatMap(({ securityId, evidence }): [string, Filing][] => evidence.inputs ? [[securityId, evidence.inputs.filing]] : []),
  ...extras.cases.map(({ securityId, inputs }): [string, Filing] => [securityId, inputs.filing]),
]), new Map());
windows.push({ formation: "2023-09-29", through: "2026-09-30", horizon: 3, roster: [...laterRows, ...megaRows] });
console.log(JSON.stringify({ windows }, null, 2));
