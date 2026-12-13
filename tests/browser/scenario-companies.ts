import companies from "../../src/data/generated/companies.json";
import { exchangeDate } from "../../src/lib/market-price";

// Scenario workflows need a current quote. Keep every other snapshot's original
// date so unavailable and stale-price states can still be exercised.
const scenarioTickers = new Set(["NVDA", "JPM", "REG"]);
const priceAsOf = exchangeDate(Date.now());
export default companies.map(company =>
  scenarioTickers.has(company.ticker) ? { ...company, priceAsOf } : company
);
