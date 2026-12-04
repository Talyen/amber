import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { readOperatingPriceSettings } from "../src/lib/operating-valuation/dated-operating-book.ts";
import { operatingPriceForecasts, type FormationCompany, type FormationPriceInputs } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";

type Period = { revenue: number; operatingIncome: number; days: number };
type Row = FormationCompany & { ticker: string; issuerId: string; comparablePeriods: { current: Period; prior: Period } | null };
type Packet = FormationPriceInputs<Row> & { formation: string };
type Book = { inputSha256: string; benchmarkRate: number; valued: { ticker: string; targets: { years: number; futureUsdPerShare: number }[] }[] };
const [retainedPath, currentPath, output] = process.argv.slice(2);
assert.ok(retainedPath && currentPath && output, "Provide retained inputs, refreshed inputs, and output file.");
const read = (name: string) => readFileSync("research/valuation/" + name);
const settings = readOperatingPriceSettings(read, {
  "fair-value-business-economics-registration.json": "5175507a59c9dc26313fad538bda1e3aa6691d8546b4ea374c0395ac32593426",
  "fair-value-operating-per-share-registration.json": "c2d04e9ca202eb76310cda39134bbfc895030c19195a39e91b42a10924896429",
  "fair-value-operating-per-share-score.json": "69759ddcec9d49cdefc96a70dde4ba28f7a51befdcf0c400f83df7a2618d6e1a",
  "fair-value-priced-growth-score.json": "003f74105a472e277952cda86792bdc53b88abe0203c3ccf7b98f5cc851498a7",
});
const terms = JSON.parse(read("fair-value-earnings-power-registration.json").toString()).model;
const shocks = ["Flat sales per day", "Flat operating margin", "Flat diluted share count", "10% lower closing price"] as const;
function change(row: Row, shock: typeof shocks[number]) {
  const periods = row.comparablePeriods;
  const shares = row.dilutedShareEvidence;
  assert.ok(periods && shares && row.signals);
  const { current, prior } = periods;
  if (shock === "10% lower closing price") {
    row.priceUsdPerShare *= .9;
    row.capitalizationUsd *= .9;
  } else if (shock === "Flat diluted share count") {
    shares.current = shares.prior;
    shares.logShareGrowth = 0;
  } else {
    const margin = (period: Period) => period.operatingIncome / period.revenue;
    if (shock === "Flat sales per day") {
      const observedMargin = margin(current);
      current.revenue = prior.revenue * current.days / prior.days;
      current.operatingIncome = current.revenue * observedMargin;
    } else {
      current.operatingIncome = current.revenue * margin(prior);
    }
    const bounded = (x: number) => Math.max(-terms.oneYearLogGrowthBound, Math.min(terms.oneYearLogGrowthBound, x));
    row.signals.revenueGrowth = bounded(Math.log((current.revenue / current.days) / (prior.revenue / prior.days)));
    row.signals.marginGrowth = bounded(Math.log(Math.max(terms.marginFloor, margin(current)) / Math.max(terms.marginFloor, margin(prior))));
  }
}
function run(path: string, bookPath: string, tickers: string[]) {
  const bytes = readFileSync(path);
  const packet = JSON.parse(bytes.toString()) as Packet;
  const book = JSON.parse(readFileSync(bookPath, "utf8")) as Book;
  assert.equal(createHash("sha256").update(bytes).digest("hex"), book.inputSha256);
  return tickers.map(ticker => {
    const company = packet.companies.find(c => c.ticker === ticker)!;
    const compute = (p: Packet) => {
      const [five] = operatingPriceForecasts(p, [5], settings).get(company.securityId)!;
      return five.capped ?? five.lead;
    };
    const target = compute(packet);
    const published = book.valued.find(c => c.ticker === ticker)!.targets.find(t => t.years === 5)!;
    assert.ok(Math.abs(target - published.futureUsdPerShare) < .000001, ticker + " baseline mismatch");
    const discount = (1 + book.benchmarkRate) ** 5;
    const effects = shocks.map(assumption => {
      const p = structuredClone(packet);
      change(p.companies.find(c => c.ticker === ticker)!, assumption);
      return { assumption, changeUsdPerShare: (compute(p) - target) / discount };
    }).sort((a, b) => Math.abs(b.changeUsdPerShare) - Math.abs(a.changeUsdPerShare));
    return { ticker, issuerId: company.issuerId, asOf: packet.formation, fairValue: target / discount, target, effects };
  });
}
const data = [...run(retainedPath, "src/data/generated/operating-valuation.json", ["NVDA", "GOOGL", "META"]),
  ...run(currentPath, "src/data/generated/operating-valuation-universe.json", ["MU", "SNDK", "TSM", "AVGO", "AMZN", "MSFT", "AAPL"])];
writeFileSync(output, JSON.stringify(data, null, 2) + "\n");
