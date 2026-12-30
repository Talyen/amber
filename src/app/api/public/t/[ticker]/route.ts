import { apiError, servePublicApi } from "@/lib/public-api";
import { getCompanySnapshot, getInsiderTradesForTickers } from "@/data/repository";
import {
  buildPublicCompanyPayload,
  formatCompanyMarkdown,
} from "@/lib/agentic-data";
import {
  COMPANY_CSV_FIELDS,
  formatCompanyCsv,
  getCompanyCsvField,
} from "@/lib/company-csv";
import { prefersMarkdown } from "@/lib/http-accept";
import { getValuationLookups } from "@/lib/official-valuation-reader";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ ticker: string }> }
) {
  return servePublicApi(request, async () => {
    const { ticker } = await params;
    const company = await getCompanySnapshot(ticker, { includeExcerpts: false });
    if (!company) {
      return apiError(404, "ticker_not_found", `Ticker ${ticker.toUpperCase()} not found in Amber coverage.`,
        "Verify the ticker symbol or query /api/v1/screener for covered companies.");
    }

    const [insiderTrades, lookups] = await Promise.all([
      getInsiderTradesForTickers([company.ticker], 5, true),
      getValuationLookups(),
    ]);
    const { operating, official } = lookups.company(company.ticker, company.cik);
    const payload = buildPublicCompanyPayload(company, insiderTrades, operating, official);
    const url = new URL(request.url);
    const format = url.searchParams.get("format");
    const field = url.searchParams.get("field");
    const headers = {
      Link: `</t/${company.ticker}>; rel="canonical", </llms.txt>; rel="describedby"; type="text/markdown"`,
    };

    if (field) {
      const selected = getCompanyCsvField(payload, field, { quoted: format === "csv" });
      if (!selected.ok) {
        return apiError(
          400,
          "invalid_field",
          `Unknown field "${field}".`,
          `Use one of: ${COMPANY_CSV_FIELDS.join(", ")}.`
        );
      }
      return new Response(selected.value, {
        headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    if (format === "csv") {
      return new Response(formatCompanyCsv(payload), {
        headers: { ...headers, "Content-Type": "text/csv; charset=utf-8" },
      });
    }

    const wantsMarkdown = format === "markdown" ||
      (format !== "json" && prefersMarkdown(request.headers.get("accept")));

    if (wantsMarkdown) {
      return new Response(formatCompanyMarkdown(payload), {
        headers: { ...headers, "Content-Type": "text/markdown; charset=utf-8" },
      });
    }

    return Response.json(payload, { headers });
  }, "Accept");
}

export {
  publicApiMethodNotAllowed as POST,
  publicApiMethodNotAllowed as PUT,
  publicApiMethodNotAllowed as PATCH,
  publicApiMethodNotAllowed as DELETE,
  publicApiOptions as OPTIONS,
} from "@/lib/public-api";
