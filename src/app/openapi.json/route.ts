import { COMPANY_CSV_FIELDS } from "@/lib/company-csv";
import { DISCOVERY_LENSES } from "@/lib/insights";
import { API_VERSION, REST_LIMIT, REST_WINDOW } from "@/lib/public-api";
import { SITE_NAME, SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

const string = { type: "string" };
const number = { type: "number" };
const integer = { type: "integer" };
const nullableNumber = { type: ["number", "null"] };
const date = { type: "string", format: "date" };
const uri = { type: "string", format: "uri" };
const nullableUri = { type: ["string", "null"], format: "uri" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const array = (items: object) => ({ type: "array", items });
const fields = (properties: Record<string, object>) => ({
  type: "object", required: Object.keys(properties), properties,
});
const limit = { type: "integer", minimum: 1, maximum: 50, default: 20 };

const filingDiff = {
  id: string, filing_type: string, filing_date: date, section: string,
  category: string, materiality: string, headline: string, summary: string, url: uri,
};
const insiderBuy = {
  filing_date: date, insider_name: string, insider_title: string,
  shares: number, price_per_share: number, total_value_m: number,
};
const nullableShareTrend = { ...nullableNumber, description: "Annualized change in diluted shares over four fiscal years. Null without comparable reported counts at both ends." };
const companyMetrics = {
  sbc_pct_revenue: number, net_dilution_4y_cagr_pct: nullableShareTrend,
  true_fcf_m: nullableNumber, true_fcf_margin_pct: nullableNumber,
  implied_10y_revenue_cagr_pct: { ...nullableNumber, description: "Solved annual revenue growth. Null when there is no solution within the model's range." },
};
const nullableDate = { type: ["string", "null"], format: "date" };
const sectorListItem = {
  sector: string, sector_slug: string, companies: integer,
  median_true_fcf_margin_pct: { ...nullableNumber, description: "Median True FCF margin, excluding banks and other equity-lens businesses. Null with fewer than three comparable companies." },
  median_sbc_pct_revenue: { ...nullableNumber, description: "Null with fewer than three companies." },
  median_net_dilution_4y_cagr_pct: nullableNumber, median_implied_10y_revenue_cagr_pct: nullableNumber,
  prices_as_of: nullableDate, url: uri, api_url: uri,
};
const sectorSummary = { method: string, ...sectorListItem };
const lensSummary = {
  lens: string, title: string, subtitle: string, criteria: string, why_it_matters: string, url: uri, api_url: uri,
};
const operatingValuation = {
  type: "object",
  description: "Dated operating-company valuation. Prices and targets are in USD per share. The estimate is based on development evidence and independent long-horizon results are pending.",
  required: ["status", "formationSession", "cutoffUtc", "benchmarkRate", "minimumDiscount"],
  properties: {
    status: { type: "string", enum: ["valued", "withheld"] },
    formationSession: date,
    cutoffUtc: { type: "string", format: "date-time" },
    benchmarkRate: number,
    minimumDiscount: number,
    formationPriceUsdPerShare: number,
    filingPeriodEnd: date,
    provisional: { type: "boolean" },
    reason: string,
    targets: array({
      type: "object",
      required: ["years", "futureUsdPerShare", "currentEquivalentUsdPerShare", "entryCeilingUsdPerShare"],
      properties: {
        years: integer,
        futureUsdPerShare: number,
        currentEquivalentUsdPerShare: number,
        entryCeilingUsdPerShare: number,
      },
    }),
  },
};
const officialValuation = {
  type: "object",
  description: "Amber's dated official valuation for this security, or a reason no estimate is available.",
  required: ["status", "ticker", "issuerId", "securityId"],
  properties: {
    status: { type: "string", enum: ["valued", "unavailable"] },
    ticker: string,
    issuerId: { type: ["string", "null"] },
    securityId: { type: ["string", "null"] },
    reason: string,
    method: string,
    modelVersion: string,
    currency: string,
    valuationDate: date,
    fiveYearTarget: number,
    fairValue: number,
    entryCeiling: number,
    hurdleRate: number,
    comparison: fields({ price: number, date, discount: number, upside: number }),
    formationMarketCapUsd: { ...number, description: "Market capitalization at the operating valuation date, in USD." },
    filingPeriodEnd: date,
    filingAcceptedAt: { type: "string", format: "date-time" },
    provisional: { type: "boolean" },
    materialAcquisition: {
      type: "object", required: ["from", "through"],
      properties: { from: date, through: date, proFormaGrowth: { ...number, description: "Year-over-year revenue growth without the purchased sales, as a fraction. The forecast uses it when present." } },
      description: "Present when an acquisition worth at least 20% of prior total assets falls inside the year-over-year comparison. Reported growth then includes purchased sales. Without proFormaGrowth, so does the forecast.",
    },
  },
};

const schemas = {
  ErrorResponse: fields({ code: string, error: string, message: string, resolution: string }),
  CompanyFundamentalsResponse: (() => {
    const schema = fields({
    ticker: string, name: string, exchange: string, sector: string, sector_slug: string, cik: string,
    price_usd: number, price_as_of: { type: ["string", "null"], format: "date" },
    market_cap_m: integer, enterprise_value_m: integer, cash_and_equiv_m: integer,
    total_debt_m: integer, net_cash_m: integer, latest_period: string,
    last_filing: fields({ type: string, date, accession_number: string }),
    metrics: fields({
      ...companyMetrics, revenue_m: integer, reported_fcf_m: nullableNumber,
      sbc_m: integer, diluted_shares_m: number,
      implied_10y_revenue_cagr_pct: { ...nullableNumber, description: "Baseline growth or its solver bound rounded to two decimal places. The reverse_dcf.status gives the interpretation." },
      reverse_dcf: {
        description: "Baseline assumptions shared with Valuation Studio. Null when Reverse DCF does not apply.",
        anyOf: [fields({
          status: { type: "string", enum: ["solved", "low", "high", "negative-ev"],
            description: "Low and high indicate growth outside the solver range. The implied growth number then gives the bound. Negative-ev indicates that the model could not use the starting enterprise value or revenue." },
          implied_revenue_cagr_pct: { ...nullableNumber, description: "Growth or its bound at model precision. Null when the starting value is invalid." },
          wacc_pct: number, terminal_ev_to_true_fcf: number, year_10_reported_fcf_margin_pct: number,
          sbc_drag_pct: number, year_10_true_fcf_margin_pct: number,
        }), { type: "null" }],
      },
    }),
    recent_filing_diffs: array(fields(filingDiff)),
    recent_insider_buys: array(fields(insiderBuy)),
    urls: fields({
      overview: uri, sbc_and_true_fcf: uri, valuation: uri, filings: uri, rss: uri,
      embed_sankey: nullableUri, embed_true_fcf: nullableUri,
    }),
      attribution: string,
    });
    return { ...schema, properties: {
      ...schema.properties, officialValuation, operatingValuation,
      valuationSensitivity: fields({
        ticker: string, issuerId: string, asOf: date, fairValue: number, target: number,
        effects: array(fields({ assumption: string, changeUsdPerShare: number })),
      }),
      researchValuation: fields({
        ticker: string, issuerId: string, asOf: date, currency: string, sourceUrl: uri,
        status: string, targetDate: date,
        scenarios: array(fields({ name: string, fairValue: number, target: number, yearFiveRevenueUsdBillions: number })),
        sensitivities: array(fields({ assumption: string, shiftPercentagePoints: number, lowerFairValue: number, higherFairValue: number })),
      }),
      operatingValuationShadow: { ...operatingValuation, deprecated: true },
    } };
  })(),
  ScreenerResponse: fields({
    total_matches: integer, returned: integer,
    companies: array((() => {
      const schema = fields({
        ticker: string, name: string, sector: string, market_cap_m: integer, ...companyMetrics, url: uri,
        fair_value_usd: nullableNumber, fair_value_upside_pct: nullableNumber,
      });
      return { ...schema, properties: {
        ...schema.properties, officialValuation, operatingValuation,
        operatingValuationShadow: { ...operatingValuation, deprecated: true },
        underpriced_valuation_basis: {
          ...fields({ as_of: date, price_usd: number, upside_pct: number }),
          description: "Price and upside at the operating valuation close used by the underpriced lens.",
        },
      } };
    })()),
    explore_url: uri, attribution: string,
  }),
  SectorListResponse: fields({ method: string, sectors: array(fields(sectorListItem)) }),
  SectorBenchmarkResponse: (() => {
    const schema = fields({
      ...sectorSummary,
      members: array(fields({
        ticker: string, name: string, market_cap_m: integer, true_fcf_margin_pct: nullableNumber,
        sbc_pct_revenue: number, net_dilution_4y_cagr_pct: nullableShareTrend, implied_10y_revenue_cagr_pct: nullableNumber, url: uri,
      })),
    });
    return { ...schema, properties: { ...schema.properties, company_vs_median: {
      ...fields({
        ticker: string, true_fcf_margin_pts: nullableNumber, sbc_pct_revenue_pts: nullableNumber,
        net_dilution_4y_cagr_pts: nullableNumber, implied_10y_revenue_cagr_pts: nullableNumber,
      }),
      description: "Present when ticker is given: the company's figure minus the sector median, in percentage points.",
    } } };
  })(),
  LensListResponse: fields({ lenses: array(fields(lensSummary)) }),
  LensResponse: fields({
    ...lensSummary, total_matches: integer, returned: integer,
    companies: array({
      ...fields({
        ticker: string, name: string, sector: string, market_cap_m: integer, ...companyMetrics, url: uri,
        fair_value_usd: nullableNumber, fair_value_upside_pct: nullableNumber,
      }),
      description: "Matches in the lens's own ranking, the same order as its page. Valuation objects appear as in the screener response.",
      additionalProperties: true,
    }),
  }),
  SignalsResponse: fields({
    filing_diffs: array(fields({ ...filingDiff, ticker: string, company_name: string })),
    insider_buys: array(fields({ ...insiderBuy, id: string, ticker: string, url: uri })),
    feed_url: uri, rss_url: uri,
  }),
};

const responseHeaders = {
  "X-API-Version": { description: "Active version.", schema: { type: "string", const: API_VERSION } },
  "RateLimit-Policy": {
    description: "Shared quota for legacy and v1 public REST endpoints, per client IP.",
    schema: { type: "string", example: `public-api;q=${REST_LIMIT};w=${REST_WINDOW}` },
  },
  RateLimit: {
    description: "Remaining quota units (r) and seconds until the current window resets (t).",
    schema: { type: "string", example: "public-api;r=119;t=31" },
  },
  "RateLimit-Limit": { description: "Requests allowed per window.", schema: integer },
  "RateLimit-Remaining": { description: "Requests remaining in the window.", schema: integer },
  "RateLimit-Reset": { description: "Seconds until the window resets.", schema: integer },
};
const retryAfter = { "Retry-After": { description: "Seconds to wait before retrying.", schema: integer } };
const content = (name: string) => ({ "application/json": { schema: ref(name) } });
const error = (description: string, headers: object = responseHeaders) => ({
  description, headers, content: content("ErrorResponse"),
});
const version = {
  name: "X-API-Version", in: "header",
  description: "Optional compatibility header. Omit it or send 1.0 when requesting v1.",
  schema: { type: "string", enum: [API_VERSION], default: API_VERSION },
};
const query = (name: string, schema: object) => ({ name, in: "query", schema });

function responses(name: string, invalid: string, ...textTypes: ("text/markdown" | "text/csv" | "text/plain")[]) {
  return {
    "200": {
      description: "Successful response.",
      headers: responseHeaders,
      content: { ...content(name), ...Object.fromEntries(textTypes.map((type) => [type, { schema: string }])) },
    },
    "400": error(invalid),
    "429": error("API quota exceeded.", { ...responseHeaders, ...retryAfter }),
    "500": error("Amber could not complete the request."),
    "503": error("Quota storage is temporarily unavailable.", { "X-API-Version": responseHeaders["X-API-Version"], ...retryAfter }),
  };
}

export function GET() {
  const spec = {
    openapi: "3.1.0",
    info: {
      title: `${SITE_NAME} Stock Screener and SEC Filings API`,
      version: "1.0.0",
      description: "Free, keyless, read-only US equity fundamentals, screening, and signals. Breaking contract changes use a new major version in the URL. Announced retirements use RFC 9745 Deprecation and RFC 8594 Sunset headers, with at least 90 days of notice.",
      contact: { name: "Amber Research", email: "research@amberstocks.com", url: `${SITE_URL}/contact` },
    },
    externalDocs: { description: "API quickstart, errors and deprecation policy", url: `${SITE_URL}/docs` },
    servers: [{ url: SITE_URL }],
    security: [],
    paths: {
      "/api/v1/t/{ticker}": {
        get: {
          operationId: "getCompanyFundamentals",
          summary: "Get company fundamentals, filing diffs and insider purchases",
          parameters: [
            { name: "ticker", in: "path", required: true, schema: { type: "string", example: "NVDA" } },
            query("format", { type: "string", enum: ["json", "markdown", "csv"] }),
            { ...query("field", { type: "string", enum: [...COMPANY_CSV_FIELDS] }),
              description: "Return one CSV column as plain text. Blank when the value is unavailable." },
            version,
          ],
          responses: {
            ...responses("CompanyFundamentalsResponse", "Unsupported API version or unknown field.", "text/markdown", "text/csv", "text/plain"),
            "404": error("Ticker is outside Amber coverage."),
          },
        },
      },
      "/api/v1/screener": {
        get: {
          operationId: "screenCompanies",
          summary: "Screen companies by sector, lens, cash flow, dilution or valuation",
          parameters: [
            query("lens", { type: "string", enum: DISCOVERY_LENSES.map((l) => l.id) }), query("sector", string),
            query("minTrueFcfMargin", number), query("maxSbcPct", number),
            query("maxImpliedCagr", number), query("maxDilution", number),
            query("minMarketCapB", number), query("limit", limit),
            query("format", { type: "string", enum: ["json", "csv"] }), version,
          ],
          responses: responses("ScreenerResponse", "Unsupported API version or invalid screener filter.", "text/csv"),
        },
      },
      "/api/v1/sectors": {
        get: {
          operationId: "listSectorBenchmarks",
          summary: "List sector medians for True FCF margin, stock compensation, share change and priced-in growth",
          parameters: [query("format", { type: "string", enum: ["json", "markdown"] }), version],
          responses: responses("SectorListResponse", "Unsupported API version.", "text/markdown"),
        },
      },
      "/api/v1/sectors/{sector}": {
        get: {
          operationId: "getSectorBenchmark",
          summary: "Get one sector's medians and companies, optionally placing a company against the medians",
          parameters: [
            { name: "sector", in: "path", required: true, schema: { type: "string", example: "semiconductors" } },
            query("ticker", string), query("format", { type: "string", enum: ["json", "markdown"] }), version,
          ],
          responses: {
            ...responses("SectorBenchmarkResponse", "Unsupported API version.", "text/markdown"),
            "404": error("Sector is not covered, or the ticker is not in that sector."),
          },
        },
      },
      "/api/v1/lenses": {
        get: {
          operationId: "listLenses",
          summary: "List curated screener lenses with their criteria",
          parameters: [query("format", { type: "string", enum: ["json", "markdown"] }), version],
          responses: responses("LensListResponse", "Unsupported API version.", "text/markdown"),
        },
      },
      "/api/v1/lenses/{lens}": {
        get: {
          operationId: "getLens",
          summary: "Get a lens's matches in its own ranking, with the criteria that define it",
          parameters: [
            { name: "lens", in: "path", required: true, schema: { type: "string", enum: DISCOVERY_LENSES.map((l) => l.id) } },
            query("limit", limit), query("format", { type: "string", enum: ["json", "markdown"] }), version,
          ],
          responses: {
            ...responses("LensResponse", "Unsupported API version or invalid limit.", "text/markdown"),
            "404": error("No lens has that name."),
          },
        },
      },
      "/api/v1/signals": {
        get: {
          operationId: "getRecentSignals",
          summary: "Get recent 10-K and 10-Q filing diffs and open-market Form 4 purchases",
          parameters: [
            query("ticker", string), query("type", { type: "string", enum: ["all", "diffs", "insiders"], default: "all" }),
            query("limit", limit), version,
          ],
          responses: responses("SignalsResponse", "Unsupported API version or invalid signal query."),
        },
      },
    },
    components: { schemas },
  };

  return Response.json(spec, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "X-API-Version": API_VERSION,
      "Cache-Control": "public, s-maxage=86400",
    },
  });
}
