import { horizonEvidence } from "../src/lib/operating-valuation/horizon-evidence.ts";
import { fiveYearOperatingCheck as operatingCheck, type Underwriting } from "../src/lib/operating-valuation/five-year-operating-check.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { cappedOperatingPrice, type CappedRule } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";

type Target = { horizonPrice: number | null; maxQuoteAtDiscount: Record<string, number> };
type Horizon = {
  forecasts: Record<string, Target>;
  underwriting: Record<string, Underwriting | null>;
};
type Company = {
  ticker: string;
  issuerId: string;
  securityId: string;
  name: string;
  formationPrice: number;
  quoteEvidence?: { sourceType?: string };
  marketCapitalizationProxy: number;
  sourceTier?: "provisional-earnings-release";
  filing: { form: string; periodEnd: string; accession: string; document?: string; sourceUrl?: string };
  healthyGrowth: boolean;
  adaptiveApproach: string;
  recentOperatingEarningsGrowth?: number | null;
  horizons: Record<string, Horizon>;
};
type Book = {
  formation: string;
  discount: number;
  benchmarkRates: number[];
  publishedPeriodicCoverage: number;
  provisionalCoverage: number;
  coveredUniverse: number;
  watchlist: string[];
  priorityReview: string[];
  companies: Company[];
  withheld: { ticker: string; name: string; securityId?: string; reason: string }[];
};
type MarketBasis = { observationMonth: string; multipliers: Record<string, number> };

type HistoricalRanges = {
  formation: string;
  model: string;
  referenceRate: number;
  horizons: Record<string, {
    multipliers: [number, number];
    minimumCapitalization: number;
    matched: number;
    formationDates: number;
  }>;
};

const { values, positionals } = parseArgs({
  options: { snapshot: { type: "string" }, shortlist: { type: "boolean" }, json: { type: "boolean" },
    "entry-check": { type: "string" }, "entry-check-sha256": { type: "string" } },
  allowPositionals: true,
});
const snapshot = values.snapshot ?? new URL("../research/valuation/company-decisions-2026-12-01-coverage-extension.json", import.meta.url);
const snapshotRaw = readFileSync(snapshot, "utf8");
const snapshotSha256 = createHash("sha256").update(snapshotRaw).digest("hex");
const book = JSON.parse(snapshotRaw) as Book;
const marketCalendar = new URL("../research/valuation/fair-value-market-cape-calendar.json", import.meta.url);
const marketMonths = (JSON.parse(readFileSync(marketCalendar, "utf8")) as { months: Record<string, MarketBasis> }).months;
const marketScenario = marketMonths[book.formation.slice(0, 7)] ?? null;
const cappedStudyPath = new URL("../research/valuation/fair-value-capped-transfer-registration.json", import.meta.url);
const cappedStudy = (JSON.parse(readFileSync(cappedStudyPath, "utf8")) as { candidates: Record<string, CappedRule> }).candidates;
const horizons = [3, 5, 7] as const;
const referenceRate = book.benchmarkRates[0];
const historicalRangesPath = new URL("../research/valuation/fair-value-decision-ranges.json", import.meta.url);
const rangeSnapshot = JSON.parse(readFileSync(historicalRangesPath, "utf8")) as HistoricalRanges;
const historicalRanges = rangeSnapshot.referenceRate === referenceRate &&
  rangeSnapshot.model === "equalBlendCappedAt40Pct" && book.formation >= rangeSnapshot.formation ? rangeSnapshot.horizons : null;
const annualValueHaircut = 0.02;
const additionalAnnualDilution = 0.01;
const stressDescription = "The combined scenario applies the lower market multiple, a 2% annual haircut to projected value and 1% additional annual dilution. It holds the reference path fixed.";
const labels = {
  upsideProtected: "Existing lead",
  growthAtReasonablePrice: "Growth at a reasonable price",
  normalizedOwnerCash: "Normalized owner cash",
  reinvestmentDcf: "Reinvestment DCF",
  moatDcf: "Moat-adjusted DCF",
  researchAdjustedDcf: "R&D-adjusted DCF",
  adaptive: "Company-selected method",
} as const;

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const compactDollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact" });
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
function usd(value: number | null | undefined) {
  return value === null || value === undefined ? "Unavailable" : dollars.format(value);
}

function cappedValue(company: Company, horizon: number, rule: CappedRule) {
  const forecasts = company.horizons[horizon].forecasts;
  return cappedOperatingPrice(forecasts.upsideProtected.horizonPrice, forecasts.growthAtReasonablePrice.horizonPrice,
    company.formationPrice, rule);
}

function entryThreshold(target: number, horizon: number) {
  return target * (1 - book.discount) / (1 + referenceRate) ** horizon;
}

function minimumTerminalPrice(quote: number, horizon: number) {
  return quote * (1 + referenceRate) ** horizon / (1 - book.discount);
}

function valueAtQuote(company: Company, horizon: number, target: number | null, quote = company.formationPrice) {
  if (target === null) return null;
  const current = target / (1 + referenceRate) ** horizon;
  return {
    target,
    current,
    maximumEntry: entryThreshold(target, horizon),
    discount: current > 0 ? 1 - quote / current : null,
  };
}

function referenceEstimate(company: Company, horizon: number) {
  if (company.healthyGrowth && horizon > 3) {
    const target = cappedValue(company, horizon, cappedStudy.equalBlendCappedAt40Pct);
    if (target !== null) return { method: "equalBlendCappedAt40Pct", label: "Capped equal blend", target };
  }
  return { method: "upsideProtected", label: labels.upsideProtected, target: company.horizons[horizon].forecasts.upsideProtected.horizonPrice };
}

function combinedStressValue(company: Company, horizon: number) {
  const target = cappedValue(company, horizon, cappedStudy.equalBlendCappedAt40Pct);
  const marketMultiplier = marketScenario?.multipliers[horizon];
  if (target === null || marketMultiplier === undefined) return null;
  return target * marketMultiplier * ((1 - annualValueHaircut) / (1 + additionalAnnualDilution)) ** horizon;
}

function historicalPriceRange(company: Company, horizon: number) {
  const evidence = historicalRanges?.[horizon];
  if (!evidence || company.marketCapitalizationProxy < evidence.minimumCapitalization) return null;
  const target = cappedValue(company, horizon, cappedStudy.equalBlendCappedAt40Pct);
  if (target === null) return null;
  const [low, high] = evidence.multipliers;
  return [low * target, high * target] as const;
}

function candidatesAtHurdle(horizon: number, estimate: (company: Company, horizon: number) => number | null) {
  return book.companies.filter(company => {
    if (!company.healthyGrowth) return false;
    const target = estimate(company, horizon);
    return target !== null && entryThreshold(target, horizon) >= company.formationPrice;
  }).map(company => company.ticker + (company.sourceTier ? "*" : ""));
}

function filingUrl(company: Company) {
  const filing = company.filing;
  return filing.sourceUrl ?? (filing.document
    ? `https://www.sec.gov/Archives/edgar/data/${Number(company.issuerId)}/${filing.accession.replaceAll("-", "")}/${filing.document}`
    : null);
}

function fiveYearBasis(company: Company) {
  const forecasts = company.horizons["5"].forecasts;
  const lead = forecasts.upsideProtected.horizonPrice;
  const growth = forecasts.growthAtReasonablePrice.horizonPrice;
  const target = cappedValue(company, 5, cappedStudy.equalBlendCappedAt40Pct);
  if (!company.healthyGrowth || target === null || lead === null || growth === null) return [];

  const hurdle = minimumTerminalPrice(company.formationPrice, 5);
  const support = [`The capped blend gives ${usd(target)} in year five, using the ${usd(lead)} lead estimate and the ${usd(growth)} growth-at-a-reasonable-price estimate.`];
  if (typeof company.recentOperatingEarningsGrowth === "number") {
    support.push(`Operating earnings per diluted share, calculated from the disclosures, changed ${percent.format(company.recentOperatingEarningsGrowth)} from the comparable period.`);
  }
  if (hurdle <= target) {
    support.push(`At the snapshot close, the ${percent.format(book.discount)} discount requires a year-five value of at least ${usd(hurdle)}. The modeled value can fall ${percent.format(1 - hurdle / target)} before the discount falls below that hurdle.`);
  } else {
    support.push(`At the snapshot close, the ${percent.format(book.discount)} discount requires a year-five value of ${usd(hurdle)}.`);
  }
  return support;
}

function passesBothFiveYearChecks(company: Company) {
  if (!company.healthyGrowth) return null;
  const stressed = valueAtQuote(company, 5, combinedStressValue(company, 5));
  const operating = operatingCheck(company);
  return stressed && operating
    ? company.formationPrice <= stressed.maximumEntry && operating.clearsOperatingHurdle : null;
}

function report(company: Company) {
  const filing = company.filing;
  const url = filingUrl(company);
  const lines = [
    `## ${company.ticker} — ${company.name}`,
    "",
    `Snapshot close ${usd(company.formationPrice)} on ${book.formation}.`,
    `Accounting source ${filing.form} for the period ending ${filing.periodEnd}.`,
  ];
  if (company.sourceTier) lines.push("The SEC earnings release supports a provisional valuation.");
  if (company.healthyGrowth) lines.push("The company passes the profitability, growth and balance-sheet checks.");
  if (url) lines.push(`[Original SEC disclosure](${url})`);
  if (book.priorityReview.includes(company.ticker)) lines.push("The stock is in the priority group for the existing watchlist.");
  else if (book.watchlist.includes(company.ticker)) lines.push("The stock is on the research watchlist.");
  const rate = referenceRate;
  const discount = percent.format(book.discount);
  lines.push("", `The current equivalent discounts each future share price at ${percent.format(rate)} per year. The maximum entry price is ${discount} below that equivalent.`, "",
    `| Horizon | Research method | Future price | Current equivalent | Maximum entry for ${discount} discount | Snapshot discount |`,
    "| --- | --- | ---: | ---: | ---: | ---: |");
  for (const horizon of horizons) {
    const estimate = referenceEstimate(company, horizon);
    const value = valueAtQuote(company, horizon, estimate.target);
    const atQuote = value?.discount;
    const displayedDiscount = typeof atQuote === "number" ? percent.format(atQuote) : "Unavailable";
    lines.push(`| ${horizon} years | ${estimate.label} | ${usd(value?.target)} | ${usd(value?.current)} | ${usd(value?.maximumEntry)} | ${displayedDiscount} |`);
  }
  lines.push("", "A negative discount means the snapshot quote is above the current equivalent. The seven-year projections remain exploratory.", "",
    "| Method | 3-year target | 5-year target | 7-year target | 5-year entry threshold |",
    "| --- | ---: | ---: | ---: | ---: |");
  for (const [model, label] of Object.entries(labels)) {
    const levels = horizons.map(horizon => usd(company.horizons[horizon].forecasts[model].horizonPrice));
    const entry = usd(company.horizons["5"].forecasts[model].maxQuoteAtDiscount[String(rate)]);
    lines.push(`| ${label} | ${levels.join(" | ")} | ${entry} |`);
  }
  if (company.healthyGrowth) {
    for (const rule of Object.values(cappedStudy)) {
      const values = horizons.map(horizon => cappedValue(company, horizon, rule));
      const target = values[1];
      const entry = target === null ? null : entryThreshold(target, 5);
      const label = `${percent.format(rule.growthWeight)} growth weight, ${percent.format(rule.adjustmentCapAsShareOfFormationPrice)} adjustment cap`;
      lines.push(`| ${label} | ${values.map(usd).join(" | ")} | ${usd(entry)} |`);
    }
    const ranges = horizons.map(horizon => historicalPriceRange(company, horizon));
    if (ranges.some(range => range !== null)) {
      const fiveYearRange = ranges[1];
      const lowerEntry = fiveYearRange === null ? null : entryThreshold(fiveYearRange[0], 5);
      const columns = ranges.map(range => range === null ? "Unavailable" : range.map(usd).join(" to "));
      lines.push(`| Historical capped-blend range relative to the index | ${columns.join(" | ")} | ${usd(lowerEntry)} |`);
    }
  }
  if (company.healthyGrowth && marketScenario) {
    const { observationMonth, multipliers } = marketScenario;
    for (const [model, label] of [[
      "upsideProtected", "Lead with market valuation scenario",
    ], [
      "growthAtReasonablePrice", "Growth valuation with market scenario",
    ]]) {
      const levels = horizons.map(horizon => {
        const level = company.horizons[horizon].forecasts[model].horizonPrice;
        return usd(level === null ? null : level * multipliers[horizon]);
      });
      const entry = company.horizons["5"].forecasts[model].maxQuoteAtDiscount[String(rate)];
      lines.push(`| ${label} | ${levels.join(" | ")} | ${usd(entry === undefined ? null : entry * multipliers["5"])} |`);
    }
    const combinedValues = horizons.map(horizon => combinedStressValue(company, horizon));
    const target = combinedValues[1];
    const entry = target === null ? null : entryThreshold(target, 5);
    lines.push(`| Capped equal blend under combined stress | ${combinedValues.map(usd).join(" | ")} | ${usd(entry)} |`,
      "", `The market scenario uses the ${observationMonth} cyclically adjusted market earnings multiple.`,
      stressDescription);
    if (entry !== null) {
      const room = entry / company.formationPrice - 1;
      lines.push(`The stressed five-year entry threshold is ${percent.format(Math.abs(room))} ${room >= 0 ? "above" : "below"} the snapshot close.`);
    }
  }
  const selectedLabel = labels[company.adaptiveApproach as keyof typeof labels];
  if (selectedLabel) lines.push("", `The company-selected estimate uses ${selectedLabel}.`);
  if (company.healthyGrowth && historicalRanges?.["5"] && historicalPriceRange(company, 5)) {
    const evidence = historicalRanges["5"];
    lines.push("", `The five-year range uses the 20th and 80th percentiles of historical errors after adjusting for the index move. It is based on ${evidence.matched} company observations across ${evidence.formationDates} overlapping dates. Its entry threshold uses the lower end. The seven-year range comes from 2000–03 formations.`);
  }
  const basis = fiveYearBasis(company);
  if (basis.length) lines.push("", basis.join(" "));
  const operating = operatingCheck(company);
  const underwriting = company.horizons["5"].underwriting;
  const stress = operating ? underwriting.fiveYearGrowthCompressedExit : underwriting.compressedExitMultiple;
  if (stress) {
    lines.push("", `At a compressed exit multiple and the historical operating margin, the 20% discount requires ${percent.format(stress.requiredAnnualRevenueGrowthAtNormalizedMargin)} annual sales growth to ${compactDollars.format(stress.requiredTerminalRevenueAtNormalizedMargin)} in year five.`,
      `The sales-history scenario gives a five-year entry threshold of ${usd(stress.quoteThresholdFor20PctDiscount)}.`);
    if (operating) lines.push(`Annualized sales growth over the five-year filing history was ${percent.format(operating.filedSalesGrowth)}.`);
  }
  return lines.join("\n");
}

function fiveYearCandidates() {
  return book.companies.filter(company => company.healthyGrowth)
    .flatMap(company => {
      const fiveYear = valueAtQuote(company, 5, cappedValue(company, 5, cappedStudy.equalBlendCappedAt40Pct));
      return fiveYear && company.formationPrice <= fiveYear.maximumEntry ? [{ company, fiveYear }] : [];
    })
    .sort((a, b) => b.company.marketCapitalizationProxy - a.company.marketCapitalizationProxy);
}

function fiveYearCandidateTable(candidates: ReturnType<typeof fiveYearCandidates>) {
  if (!candidates.length) return "No company clears the five-year entry threshold.";
  const discount = percent.format(book.discount);
  return [
    `| Stock | Market cap estimate | Snapshot close | Year-five price | Current equivalent | Discount at close | Maximum entry for ${discount} discount | Maximum entry under combined stress |`,
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...candidates.map(({ company, fiveYear }) => {
      const stress = valueAtQuote(company, 5, combinedStressValue(company, 5));
      const columns = [
        company.ticker + (company.sourceTier ? "*" : ""), compactDollars.format(company.marketCapitalizationProxy),
        usd(company.formationPrice), usd(fiveYear.target), usd(fiveYear.current),
        fiveYear.discount === null ? "Unavailable" : percent.format(fiveYear.discount),
        usd(fiveYear.maximumEntry), usd(stress?.maximumEntry),
      ];
      return `| ${columns.join(" | ")} |`;
    }),
  ].join("\n");
}

function shortlistReport(candidates: ReturnType<typeof fiveYearCandidates>) {
  const discount = percent.format(book.discount);
  const name = (company: Company) => company.ticker + (company.sourceTier ? "*" : "");
  const passesMarketAndOperating = candidates.map(({ company }) => company).filter(passesBothFiveYearChecks);
  const summary = [
    `# Operating-company shortlist as of ${book.formation}`,
    "",
    `${candidates.length} healthy, profitable growers clear the modeled five-year ${discount} discount. The list is ordered by estimated market capitalization. The three-year price comes from the lead model. The capped blend supplies the five- and seven-year prices. Entry prices use the ${percent.format(referenceRate)} annual reference path.`,
    "",
    "| Company | Market cap | Snapshot close | Year 3 | Year 5 | Year 7 | Five-year entry | Combined stress entry |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...candidates.map(({ company, fiveYear }) => {
      const prices = horizons.map(horizon => usd(referenceEstimate(company, horizon).target));
      const stress = valueAtQuote(company, 5, combinedStressValue(company, 5));
      return `| ${[name(company), compactDollars.format(company.marketCapitalizationProxy), usd(company.formationPrice),
        ...prices, usd(fiveYear.maximumEntry), usd(stress?.maximumEntry)].join(" | ")} |`;
    }),
    "",
    `\\* Provisional earnings-release valuation. ${stressDescription}`,
    ...(marketScenario ? ["", `Both the combined valuation stress and the operating check clear the entry hurdle for ${passesMarketAndOperating.map(name).join(", ") || "no company in this snapshot"}. The base valuation determines shortlist membership. The stress tests show the assumptions each call depends on.`] : []),
    "",
    "## Operating assumptions",
    "",
    `The operating check holds diluted shares and the historical margin fixed and compresses the lower of the current and modeled exit multiples by 20%. Compare the annual sales growth required for the ${discount} discount with the company’s five-year filed sales growth.`,
    "",
    "| Company | Filed sales growth | Required sales growth | Year-five sales required | Exit operating earnings multiple | Entry using filed growth |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...candidates.map(({ company }) => {
      const check = operatingCheck(company);
      const columns = check ? [percent.format(check.filedSalesGrowth), percent.format(check.requiredSalesGrowth),
        compactDollars.format(check.requiredTerminalRevenueUsd),
        `${check.exitOperatingEarningsMultiple.toFixed(1)}×`, usd(check.entryCeilingUsdPerShare)]
        : ["Unavailable", "Unavailable", "Unavailable", "Unavailable", "Unavailable"];
      return `| ${[name(company), ...columns].join(" | ")} |`;
    }),
    "",
    "## What would break each call",
  ];
  for (const { company } of candidates) {
    const basis = fiveYearBasis(company);
    const check = operatingCheck(company);
    if (check) {
      const scenario = `At the compressed multiple, the operating case needs ${compactDollars.format(check.requiredTerminalRevenueUsd)} of sales in year five.`;
      const growthGap = check.requiredSalesGrowth - check.filedSalesGrowth;
      const growth = growthGap > 0
        ? `That requires annual sales growth ${(100 * growthGap).toFixed(1)} percentage points above the filed five-year rate.`
        : `The filed five-year rate clears that growth requirement.`;
      basis.push(`${scenario} ${growth}`);
    }
    const source = filingUrl(company);
    summary.push("", `### ${name(company)} · ${company.name}`, "", basis.join(" ") +
      (source ? ` [SEC ${company.filing.form}, period ending ${company.filing.periodEnd}](${source})` : ""));
  }
  return summary.join("\n");
}

function pricedCompany(company: Company, shortlist: ReadonlySet<string>) {
  const { ticker, name, issuerId, securityId, formationPrice, marketCapitalizationProxy, sourceTier, filing } = company;
  const operating = operatingCheck(company);
  return { status: "valued" as const, ticker, name, issuerId, securityId, quoteUsdPerShare: formationPrice,
    quoteSource: company.quoteEvidence?.sourceType ?? null, estimatedMarketCapUsd: marketCapitalizationProxy,
    passesOperatingScreen: company.healthyGrowth, onFiveYearShortlist: shortlist.has(ticker),
    filing: { form: filing.form, periodEnd: filing.periodEnd, accession: filing.accession, url: filingUrl(company),
      basis: sourceTier ?? "periodic-filing" },
    horizons: horizons.map(years => {
      const estimate = referenceEstimate(company, years);
      const value = valueAtQuote(company, years, estimate.target);
      const stress = company.healthyGrowth ? valueAtQuote(company, years, combinedStressValue(company, years)) : null;
      return { years, ...horizonEvidence(formationPrice, years), method: estimate.method, targetUsdPerShare: value?.target ?? null,
        currentEquivalentUsdPerShare: value?.current ?? null, entryCeilingUsdPerShare: value?.maximumEntry ?? null,
        discountAtSnapshot: value?.discount ?? null, clearsEntryCeiling: value && formationPrice <= value.maximumEntry,
        combinedStressEntryCeilingUsdPerShare: stress?.maximumEntry ?? null,
        historicalTargetRangeUsdPerShare: company.healthyGrowth ? historicalPriceRange(company, years) : null };
    }),
    fiveYearOperatingCheck: operating,
    clearsBothFiveYearChecks: passesBothFiveYearChecks(company) };
}

type EntryCheckRow = { ticker: string; status: string; quoteStatus: string; priorClose: number;
  newClose: number | null; fiveYearEntryCeiling: number | null; estimatedMarketCapAtFormation: number };
type EntryCheck = { valuationSha256: string; valuationSession: string; quoteSession: string; rows: EntryCheckRow[] };
type DatedEntryCheck = { session: string; sha256: string; rows: Map<string, EntryCheckRow> };
const verifiedCloseStatuses = new Set(["nyse-primary-close", "nasdaq-corroborated-display-close"]);

function loadEntryCheck(path: string, expectedDigest?: string): DatedEntryCheck {
  const raw = readFileSync(path);
  const sha256 = createHash("sha256").update(raw).digest("hex");
  if (expectedDigest !== undefined) assert.equal(sha256, expectedDigest, "Entry check does not match the pinned digest.");
  const check = JSON.parse(raw.toString("utf8")) as EntryCheck;
  assert.equal(check.valuationSha256, snapshotSha256, "Entry check uses a different valuation snapshot.");
  assert.equal(check.valuationSession, book.formation, "Entry check uses a different formation date.");
  assert.match(check.quoteSession, /^\d{4}-\d{2}-\d{2}$/);
  const sessionTime = Date.parse(check.quoteSession);
  assert.ok(Number.isFinite(sessionTime) && new Date(sessionTime).toISOString().slice(0, 10) === check.quoteSession &&
    check.quoteSession > book.formation, "Entry check requires a later quote session.");
  assert.ok(Array.isArray(check.rows), "Entry check rows are missing.");
  const eligible = new Map(book.companies.filter(company => company.healthyGrowth).map(company => [company.ticker, company]));
  const rows = new Map<string, EntryCheckRow>();
  for (const row of check.rows) {
    const company = eligible.get(row.ticker);
    assert.ok(company && !rows.has(row.ticker), `Unexpected or duplicate entry check company: ${row.ticker}.`);
    const ceiling = valueAtQuote(company, 5, referenceEstimate(company, 5).target)?.maximumEntry ?? null;
    assert.equal(row.priorClose, company.formationPrice, `Formation close differs for ${row.ticker}.`);
    assert.equal(row.fiveYearEntryCeiling, ceiling, `Five-year ceiling differs for ${row.ticker}.`);
    assert.equal(row.estimatedMarketCapAtFormation, company.marketCapitalizationProxy, `Formation market cap differs for ${row.ticker}.`);
    assert.equal(typeof row.quoteStatus, "string", `Quote status is missing for ${row.ticker}.`);
    const quote = row.newClose;
    assert.ok(quote === null || (Number.isFinite(quote) && quote > 0 && verifiedCloseStatuses.has(row.quoteStatus)),
      `Invalid verified close for ${row.ticker}.`);
    const status = quote === null || ceiling === null ? "unresolved"
      : quote <= ceiling ? (row.priorClose <= ceiling ? "still-below-ceiling" : "entered")
      : (row.priorClose <= ceiling ? "exited" : "still-above-ceiling");
    assert.equal(row.status, status, `Entry state differs for ${row.ticker}.`);
    rows.set(row.ticker, row);
  }
  assert.equal(rows.size, eligible.size, "Entry check must account for every eligible company.");
  return { session: check.quoteSession, sha256, rows };
}

function entryAtLaterQuote(company: Company, row: EntryCheckRow | undefined) {
  const quote = row?.newClose ?? null;
  const operating = operatingCheck(company);
  const stress = valueAtQuote(company, 5, combinedStressValue(company, 5));
  return {
    status: row?.status ?? "outside-entry-screen",
    quoteSource: row?.quoteStatus ?? null,
    quoteUsdPerShare: quote,
    horizons: horizons.map(years => {
      const value = quote === null ? null : valueAtQuote(company, years, referenceEstimate(company, years).target, quote);
      return { years, discountAtQuote: value?.discount ?? null,
        clearsEntryCeiling: value && quote !== null ? quote <= value.maximumEntry : null };
    }),
    onFiveYearShortlist: row ? quote !== null && (row.status === "entered" || row.status === "still-below-ceiling") &&
      cappedValue(company, 5, cappedStudy.equalBlendCappedAt40Pct) !== null : false,
    fiveYearRequiredSalesGrowth: quote !== null && operating
      ? (1 + operating.requiredSalesGrowth) * (quote / company.formationPrice) ** (1 / 5) - 1 : null,
    clearsBothFiveYearChecks: quote !== null && company.healthyGrowth && stress && operating
      ? quote <= stress.maximumEntry && quote <= operating.entryCeilingUsdPerShare : null,
  };
}

type PricedCompany = ReturnType<typeof pricedCompany> & {
  formationFiveYearShortlist?: boolean;
  laterEntry?: ReturnType<typeof entryAtLaterQuote>;
};

function jsonReport(requested: string[], check?: DatedEntryCheck) {
  const candidates = fiveYearCandidates();
  const shortlist = new Set(candidates.map(({ company }) => company.ticker));
  const ordered = book.companies.toSorted((a, b) => b.marketCapitalizationProxy - a.marketCapitalizationProxy);
  const checked = check ? new Map(ordered.map(company => [company.ticker, entryAtLaterQuote(company, check.rows.get(company.ticker))])) : undefined;
  const laterShortlist = checked ? ordered.filter(company => checked.get(company.ticker)?.onFiveYearShortlist) : [];
  const priced = (company: Company): PricedCompany => {
    const baseline = pricedCompany(company, shortlist);
    const laterEntry = checked?.get(company.ticker);
    return laterEntry ? { ...baseline, formationFiveYearShortlist: baseline.onFiveYearShortlist,
      onFiveYearShortlist: laterEntry.onFiveYearShortlist, laterEntry } : baseline;
  };
  const withheld = ({ ticker, securityId, name, reason }: Book["withheld"][number]) =>
    ({ status: "withheld" as const, ticker, securityId, name, reason });
  const get = (ticker: string) => {
    const company = book.companies.find(row => row.ticker === ticker);
    if (company) return priced(company);
    const blocked = book.withheld.find(row => row.ticker === ticker);
    if (blocked) return withheld(blocked);
    process.exitCode = 1;
    return { status: "absent" as const, ticker };
  };
  const shortlistView = values.shortlist || (check && !values.json && requested.length === 0);
  const companies = shortlistView ? (check ? laterShortlist : candidates.map(({ company }) => company)).map(priced)
    : requested.length ? requested.map(get)
      : [...ordered.map(priced), ...book.withheld.map(withheld)];
  return { version: 1, scope: "operating-company valuation research", formation: book.formation,
    snapshotSha256, annualReferenceRate: referenceRate,
    minimumDiscount: book.discount, coverage: { screened: book.coveredUniverse, periodic: book.publishedPeriodicCoverage,
      provisional: book.provisionalCoverage, withheld: book.withheld.length,
      fiveYearShortlist: check ? laterShortlist.length : shortlist.size },
    ...(check ? { entryCheck: { quoteSession: check.session, reportSha256: check.sha256,
      eligible: check.rows.size, qualifiedQuotesReported: [...check.rows.values()].filter(row => row.newClose !== null).length,
      formationFiveYearShortlist: shortlist.size } } : {}), companies };
}

function laterEntryReport(report: ReturnType<typeof jsonReport>) {
  const { formation, entryCheck, companies } = report;
  assert.ok(entryCheck);
  const lines = [
    `# Company entry review for ${entryCheck.quoteSession}`,
    "",
    `Valuation forecasts and market-cap estimates are dated ${formation}. The entry-check report supplies qualified closes for ${entryCheck.qualifiedQuotesReported} of ${entryCheck.eligible} eligible companies. ${report.coverage.fiveYearShortlist} clear the five-year entry ceiling.`,
    "",
    "| Company | Later close | Year 3 | Year 5 | Year 7 | Five-year entry | Five-year status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  const hurdleDetails: string[] = [];
  const robust: string[] = [];
  for (const company of companies) {
    if (company.status !== "valued") {
      lines.push(`| ${company.ticker} | — | — | — | — | — | ${company.status} |`);
      continue;
    }
    const entry = company.laterEntry;
    assert.ok(entry, `Missing later entry result for ${company.ticker}.`);
    const label = company.filing.basis === "provisional-earnings-release" ? `${company.ticker}*` : company.ticker;
    const status = entry.status.replaceAll("-", " ");
    lines.push(`| ${label} | ${usd(entry.quoteUsdPerShare)} | ${company.horizons.map(h => usd(h.targetUsdPerShare)).join(" | ")} | ${usd(company.horizons[1].entryCeilingUsdPerShare)} | ${status} |`);
    if (entry.clearsBothFiveYearChecks) robust.push(label);
    if (entry.fiveYearRequiredSalesGrowth !== null && company.fiveYearOperatingCheck &&
        (entry.status === "entered" || positionals.length > 0)) {
      const filed = percent.format(company.fiveYearOperatingCheck.filedSalesGrowth);
      const required = percent.format(entry.fiveYearRequiredSalesGrowth);
      const operatingBasis = `At the later close, the five-year operating scenario requires ${required} annual sales growth at its compressed multiple. The filed five-year rate was ${filed}.`;
      const source = company.filing.url ? ` [Original ${company.filing.form}](${company.filing.url})` : "";
      hurdleDetails.push(`**${label}**. ${operatingBasis}${source}`);
    }
  }
  if (robust.length > 0) lines.push("", `Both operating and valuation stress checks clear at the later close for ${robust.join(", ")}.`);
  return [...lines, "", "\\* Provisional earnings-release valuation.", ...hurdleDetails.flatMap(line => ["", line])].join("\n");
}

const requested = positionals.map(ticker => ticker.toUpperCase().replaceAll(".", "-"));
if (values.shortlist && requested.length) throw new Error("Select either --shortlist or individual symbols.");
if (values["entry-check-sha256"] && !values["entry-check"]) throw new Error("An entry-check digest requires an entry-check report.");
if (values["entry-check"]) {
  const check = loadEntryCheck(values["entry-check"], values["entry-check-sha256"]);
  const output = jsonReport(requested, check);
  console.log(values.json ? JSON.stringify(output, null, 2) : laterEntryReport(output));
} else if (values.json) {
  console.log(JSON.stringify(jsonReport(requested), null, 2));
} else if (values.shortlist) {
  console.log(shortlistReport(fiveYearCandidates()));
} else if (!requested.length) {
  const candidates = fiveYearCandidates();
  const stressRows = horizons.map(horizon => {
    const base = candidatesAtHurdle(horizon, (company, years) => cappedValue(company, years, cappedStudy.equalBlendCappedAt40Pct));
    const stressed = marketScenario ? candidatesAtHurdle(horizon, combinedStressValue).join(", ") || "None" : "Unavailable";
    return `| ${horizon} years | ${base.join(", ") || "None"} | ${stressed} |`;
  });
  const historicalCandidates = candidatesAtHurdle(5, (company, years) => historicalPriceRange(company, years)?.[0] ?? null);
  const operatingCandidates = candidates.map(({ company }) => company).filter(company =>
    operatingCheck(company)?.clearsOperatingHurdle).map(company => company.ticker + (company.sourceTier ? "*" : ""));
  const marketCandidates = marketScenario ? book.watchlist.filter(ticker => {
    const company = book.companies.find(row => row.ticker === ticker);
    const target = company?.horizons["5"].forecasts.growthAtReasonablePrice.horizonPrice;
    return company && typeof target === "number" &&
      entryThreshold(target * marketScenario.multipliers["5"], 5) >= company.formationPrice;
  }) : [];
  console.log(`# Company valuations as of ${book.formation}\n\n` +
    `${book.publishedPeriodicCoverage} periodic-filing valuations and ${book.provisionalCoverage} provisional earnings-release ${book.provisionalCoverage === 1 ? "valuation" : "valuations"} across ${book.coveredUniverse} screened issuers.\n\n` +
    `Five-year candidates from the capped equal blend, ordered by market capitalization. Current equivalents use a ${percent.format(referenceRate)} annual reference path.\n\n` +
    `${fiveYearCandidateTable(candidates)}\n\n` +
    `Companies clearing the entry hurdle under the capped equal blend\n\n` +
    `| Horizon | Base | Combined stress |\n| --- | --- | --- |\n${stressRows.join("\n")}\n\n` +
    `\\* Provisional earnings-release valuation. ${stressDescription}\n\n` +
    (historicalRanges ? `Five-year candidates clearing the historical downside\n\n${historicalCandidates.join(", ") || "None"}\n\n` : "") +
    `Five-year candidates clearing the longer-history and compressed-multiple scenario\n\n` +
    `${operatingCandidates.join(", ") || "None"}\n\n` +
    (marketScenario ? `Watchlist names clearing the five-year market scenario\n\n${marketCandidates.join(", ") || "None"}\n\n` : "") +
    `Priority watchlist for review\n\n${book.priorityReview.join(", ")}\n\n` +
    "Open an individual company with `pnpm valuation:company TICKER` or the full analysis with `pnpm valuation:company --shortlist`.");
} else {
  const output = [];
  for (const ticker of requested) {
    const company = book.companies.find(row => row.ticker === ticker);
    const withheld = book.withheld.find(row => row.ticker === ticker);
    if (company) output.push(report(company));
    else if (withheld) {
      output.push(`## ${ticker} — ${withheld.name}\n\nThe ${book.formation} screen withheld a valuation. Recorded reason — ${withheld.reason.replaceAll("-", " ")}.`);
    } else {
      output.push(`## ${ticker}\n\nThe ${book.formation} snapshot has no entry for this symbol.`);
      process.exitCode = 1;
    }
  }
  console.log(output.join("\n\n"));
}
