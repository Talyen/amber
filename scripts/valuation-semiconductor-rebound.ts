/** Freeze matched counterfactuals from the original evidence, before opening any terminal prices. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readOperatingPriceSettings } from "../src/lib/operating-valuation/dated-operating-book.ts";
import { operatingPricesForPeers, type FormationCompany } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";

const [archive, output, selection] = process.argv.slice(2);
assert.ok(archive && output, "Provide the valuation archive and a new formation output file.");
assert.ok(selection === undefined || selection === "largest-25");
const read = (name: string) => readFileSync(join("research/valuation", name));
const pins = {
  "fair-value-business-economics-registration.json": "5175507a59c9dc26313fad538bda1e3aa6691d8546b4ea374c0395ac32593426",
  "fair-value-operating-per-share-registration.json": "c2d04e9ca202eb76310cda39134bbfc895030c19195a39e91b42a10924896429",
  "fair-value-operating-per-share-score.json": "69759ddcec9d49cdefc96a70dde4ba28f7a51befdcf0c400f83df7a2618d6e1a",
  "fair-value-priced-growth-score.json": "003f74105a472e277952cda86792bdc53b88abe0203c3ccf7b98f5cc851498a7",
};
const settings = readOperatingPriceSettings(read, pins);
const terms = JSON.parse(read("fair-value-earnings-power-registration.json").toString()).model;
type Fact = { acceptedAt: string; start: string; end: string; value: number; accession: string };
type Annual = { periodEndDate: string; fiscalYear: string; revenue: number; operatingIncome: number;
  netIncome: number; dilutedShares: number; evidence: Record<string, Fact[]> };
type Evidence = { securityId: string; annuals: Annual[]; latest: { sic: number; cik: string; name: string; acceptedAt: string } | null;
  marketCapShares: Fact | null; quote: { date: string; price: number; ticker: string } | null };
type Period = { days: number; revenue: number; operatingIncome: number; start: string; end: string; accession: string };
function period(a: Annual, cutoff: number): Period | null {
  for (const key of ["revenue", "operatingIncome", "dilutedShares", "netIncome"]) {
    for (const f of a.evidence[key] ?? []) assert.ok(Date.parse(f.acceptedAt) <= cutoff);
  }
  const sales = a.evidence.revenue?.find(f => f.end === a.periodEndDate && Math.abs(f.value / 1e6 - a.revenue) < .001);
  if (!sales || !(a.revenue > 0) || !Number.isFinite(a.operatingIncome)) return null;
  const days = (Date.parse(sales.end) - Date.parse(sales.start)) / 86400000 + 1;
  return days >= 350 && days <= 380 ? { days, start: sales.start, end: sales.end, accession: sales.accession,
    revenue: a.revenue * 1e6, operatingIncome: a.operatingIncome * 1e6 } : null;
}
const dailyGrowth = (a: Period, b: Period) => Math.log((a.revenue / a.days) / (b.revenue / b.days));
const margin = (p: Period) => p.operatingIncome / p.revenue;
function signals(a: Period, b: Period) {
  const bound = (x: number) => Math.max(-terms.oneYearLogGrowthBound, Math.min(terms.oneYearLogGrowthBound, x));
  return { revenueGrowth: bound(dailyGrowth(a, b)), marginGrowth: bound(Math.log(
    Math.max(terms.marginFloor, margin(a)) / Math.max(terms.marginFloor, margin(b)))) };
}
function company(e: Evidence, decisionAt: string) {
  const cutoff = Date.parse(decisionAt);
  const { latest, quote, marketCapShares } = e;
  if (!latest || !quote || !marketCapShares || quote.date !== decisionAt.slice(0,10) ||
      (latest.sic >= 6000 && latest.sic < 6800) || !(marketCapShares.value > 0 && quote.price > 0)) return;
  assert.ok(Date.parse(latest.acceptedAt) <= cutoff && Date.parse(marketCapShares.acceptedAt) <= cutoff);
  const annuals = e.annuals.filter(a => a.fiscalYear.startsWith("FY")).slice(-3);
  if (annuals.length !== 3) return;
  const [old, prior, current] = annuals.map(a => period(a, cutoff));
  if (!old || !prior || !current || Date.parse(current.start) - Date.parse(prior.end) !== 86400000 ||
      Date.parse(prior.start) - Date.parse(old.end) !== 86400000 || cutoff - Date.parse(current.end) > 457 * 86400000 ||
      !(current.operatingIncome > 0 && annuals[2].netIncome > 0 && annuals[2].dilutedShares > 0 && annuals[1].dilutedShares > 0)) return;
  return { securityId: e.securityId, ticker: quote.ticker, issuerId: latest.cik, sic: latest.sic, priceUsdPerShare: quote.price,
    capitalizationUsd: marketCapShares.value * quote.price, comparablePeriods: { current, prior }, old,
    dilutedShareEvidence: { current: annuals[2].dilutedShares * 1e6, prior: annuals[1].dilutedShares * 1e6,
      logShareGrowth: Math.log(annuals[2].dilutedShares / annuals[1].dilutedShares) },
    signals: signals(current, prior), forecastPeerContext: "periodic" } satisfies FormationCompany & Record<string, unknown>;
}
const years = [3,5,7];
const windows = [];
for (const [vintage, fund] of [["2020q2","SPY"], ["2021q1","SPY"], ["2014q3","IVV"]]) {
  const folder = join(archive, "operating-size-horizons-" + vintage, fund + "-freeze");
  const manifest = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
  const bytes = readFileSync(join(folder, "evidence.jsonl"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.evidenceSha256);
  const evidence: Evidence[] = bytes.toString().trim().split("\n").map(line => JSON.parse(line));
  const peers = evidence.map(e => company(e, manifest.decisionAt)).filter(r => r !== undefined);
  const targets = (rows: typeof peers, id: string) => operatingPricesForPeers(rows, years, settings)
    .get(id)!.map((p,i) => i > 0 ? p.capped ?? p.lead : p.lead);
  if (selection === "largest-25") {
    const prices = operatingPricesForPeers(peers, years, settings);
    const companies = peers.toSorted((a, b) => b.capitalizationUsd - a.capitalizationUsd).slice(0,25).map(row => ({
      id: row.securityId, issuer: row.issuerId, ticker: row.ticker, price: row.priceUsdPerShare, capitalization: row.capitalizationUsd,
      filing: row.comparablePeriods.current, baseline: prices.get(row.securityId)!.map((p,i) => i > 0 ? p.capped ?? p.lead : p.lead),
      benchmark: years.map(year => row.priceUsdPerShare * 1.1 ** year),
    }));
    windows.push({ date: manifest.decisionAt.slice(0,10), peers: peers.length, evidenceSha256: manifest.evidenceSha256, companies });
    continue;
  }
  const companies = peers.filter(row => row.sic === 3674).map(row => {
    const { current, prior } = row.comparablePeriods;
    const growth = dailyGrowth(current, prior), oldGrowth = dailyGrowth(prior, row.old);
    const currentMargin = margin(current), oldMargin = (margin(prior) + margin(row.old)) / 2;
    const capSales = growth - oldGrowth > .10, capMargin = currentMargin - oldMargin > .05;
    const changed = structuredClone(row);
    const adjusted = changed.comparablePeriods.current;
    if (capSales) adjusted.revenue *= Math.exp((oldGrowth - growth) / 2);
    if (capSales || capMargin) adjusted.operatingIncome = adjusted.revenue * (capMargin ? (currentMargin + oldMargin) / 2 : currentMargin);
    changed.signals = signals(adjusted, prior);
    return { ticker: row.ticker, issuer: row.issuerId, id: row.securityId, price: row.priceUsdPerShare, periods: [row.old, prior, current],
      growth, oldGrowth, currentMargin, oldMargin, capSales, capMargin, baseline: targets(peers, row.securityId),
      candidate: targets(peers.map(r => r === row ? changed : r), row.securityId), benchmark: years.map(y => row.priceUsdPerShare * 1.1 ** y) };
  });
  const eligible = new Set(companies.map(row => row.id));
  windows.push({ date: manifest.decisionAt.slice(0,10), role: vintage === "2014q3" ? "reserved" : "development",
    holdings: manifest.originalHoldings, peers: peers.length, evidenceSha256: manifest.evidenceSha256, companies,
    excludedSemiconductors: evidence.filter(e => e.latest?.sic === 3674 && !eligible.has(e.securityId)).map(e => e.latest!.name) });
}
writeFileSync(output, JSON.stringify({ years, windows }, null, 2) + "\n", { flag: "wx" });
