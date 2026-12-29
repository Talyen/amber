import type { Metadata } from "next";
import Link from "next/link";
import { TopNav } from "@/components/TopNav";
import { SITE_URL } from "@/lib/site";

export const metadata: Metadata = {
  title: { absolute: "Amber API Documentation | Stock Screener and SEC Filings" },
  description:
    "Free, read-only SEC EDGAR fundamental data REST API, Markdown endpoints, and Streamable HTTP MCP server for AI agents and researchers.",
  alternates: {
    canonical: `${SITE_URL}/docs`,
  },
};

export default function DocsPage() {
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="legal" />
      <main className="mx-auto max-w-3xl px-4 pb-16 pt-10 sm:px-6">
        <h1 className="text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">
          Amber API Documentation
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
          Amber provides free, read-only, SEC EDGAR-verified fundamental data for 700+ Nasdaq and NYSE companies with no API key required. The endpoints return JSON with links back to interactive charts. The company endpoint also serves Markdown.
        </p>

        <div className="mt-8 space-y-8 text-sm leading-relaxed text-[var(--text-secondary)]">
          <section>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              1. Quickstart &amp; Discovery
            </h2>
            <p className="mt-2">
              No authentication is required for read-only public endpoints. Start from the machine-readable index or OpenAPI 3.1 specification:
            </p>
            <ul className="mt-3 list-disc space-y-1.5 pl-5 font-mono-num text-xs">
              <li>
                Agent Index:{" "}
                {/* oxlint-disable-next-line nextjs/no-html-link-for-pages */}
                <a href="/llms.txt" className="text-[var(--amber)] hover:underline">
                  {SITE_URL}/llms.txt
                </a>
              </li>
              <li>
                OpenAPI 3.1 Spec:{" "}
                {/* oxlint-disable-next-line nextjs/no-html-link-for-pages */}
                <a href="/openapi.json" className="text-[var(--amber)] hover:underline">
                  {SITE_URL}/openapi.json
                </a>
              </li>
              <li>
                Streamable HTTP MCP Server:{" "}
                <Link href="/mcp" className="text-[var(--amber)] hover:underline">
                  {SITE_URL}/api/mcp
                </Link>
              </li>
              <li>
                RSS / Atom Feed:{" "}
                {/* oxlint-disable-next-line nextjs/no-html-link-for-pages */}
                <a href="/feed.xml" className="text-[var(--amber)] hover:underline">
                  {SITE_URL}/feed.xml
                </a>
              </li>
            </ul>
          </section>

          <section>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              2. REST Endpoints
            </h2>
            <div className="mt-3 space-y-4">
              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4">
                <div className="font-mono-num text-xs font-semibold text-[var(--text-primary)]">
                  GET /api/v1/t/{"{ticker}"}
                </div>
                <p className="mt-1.5">
                  Full company fundamentals, valuation, and SEC signals. Supports JSON, Markdown (<code className="font-mono-num text-xs">?format=markdown</code> or <code className="font-mono-num text-xs">Accept: text/markdown</code>), CSV (<code className="font-mono-num text-xs">?format=csv</code>), or a single spreadsheet scalar (<code className="font-mono-num text-xs">?field=fair_value_usd</code>).
                </p>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-xs">
                  <li>
                    <code className="font-mono-num">officialValuation</code>: five-year target, fair value per share, valuation date, comparison close, or unavailable reason.
                  </li>
                  <li>
                    <code className="font-mono-num">metrics</code>: SEC-verified revenue, FCF, SBC, True FCF, 4Y net dilution, recent 10-K/10-Q diffs, and Form 4 insider buys.
                  </li>
                  <li>
                    <code className="font-mono-num">metrics.reverse_dcf</code>: baseline assumptions and solver status (<code className="font-mono-num">low</code>/<code className="font-mono-num">high</code> indicate a bound; <code className="font-mono-num">negative-ev</code> has no starting value).
                  </li>
                </ul>
                <pre className="mt-2.5 overflow-x-auto rounded-lg bg-[var(--bg)] p-2.5 font-mono-num text-xs text-[var(--text-primary)]">
{`curl -s "${SITE_URL}/api/v1/t/NVDA"
curl -s -H "Accept: text/markdown" "${SITE_URL}/api/v1/t/NVDA"`}
                </pre>
              </div>

              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4">
                <div className="font-mono-num text-xs font-semibold text-[var(--amber)]">
                  GET /api/v1/screener
                </div>
                <p className="mt-1.5">
                  Screen 700+ companies by <code className="font-mono-num text-xs">lens</code>, <code className="font-mono-num text-xs">sector</code>, <code className="font-mono-num text-xs">minTrueFcfMargin</code>, <code className="font-mono-num text-xs">maxSbcPct</code>, <code className="font-mono-num text-xs">maxImpliedCagr</code>, <code className="font-mono-num text-xs">maxDilution</code>, <code className="font-mono-num text-xs">minMarketCapB</code>, and <code className="font-mono-num text-xs">limit</code> (1–50).
                </p>
                <pre className="mt-2.5 overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--bg)] p-2.5 font-mono-num text-xs text-[var(--text-primary)]">
{`curl -s "${SITE_URL}/api/v1/screener?lens=cash-machines&minTrueFcfMargin=20&maxSbcPct=5&limit=10"`}
                </pre>
              </div>

              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4">
                <div className="font-mono-num text-xs font-semibold text-[var(--amber)]">
                  GET /api/v1/sectors/{"{sector}"}
                </div>
                <p className="mt-1.5">
                  Sector medians for True FCF margin, stock compensation, share change and priced-in growth, with every covered company. Add <code className="font-mono-num text-xs">ticker</code> to get that company&apos;s gap to each median. <code className="font-mono-num text-xs">/api/v1/sectors</code> lists all sectors and their slugs. For a curated screen ranked the way its page ranks it, use <code className="font-mono-num text-xs">/api/v1/lenses/{"{lens}"}</code>; <code className="font-mono-num text-xs">/api/v1/lenses</code> lists them with their criteria.
                </p>
                <pre className="mt-2.5 overflow-x-auto rounded-lg bg-[var(--bg)] p-2.5 font-mono-num text-xs text-[var(--text-primary)]">
{`curl -s "${SITE_URL}/api/v1/sectors/semiconductors?ticker=NVDA"`}
                </pre>
              </div>

              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4">
                <div className="font-mono-num text-xs font-semibold text-[var(--amber)]">
                  GET /api/v1/signals
                </div>
                <p className="mt-1.5">
                  Fetch recent high-materiality SEC 10-K/10-Q filing diffs and open-market Form 4 executive buys. Filter by <code className="font-mono-num text-xs">ticker</code>, <code className="font-mono-num text-xs">type</code> (<code className="font-mono-num text-xs">all</code> | <code className="font-mono-num text-xs">diffs</code> | <code className="font-mono-num text-xs">insiders</code>), and <code className="font-mono-num text-xs">limit</code> (1–50).
                </p>
                <pre className="mt-2.5 overflow-x-auto rounded-lg bg-[var(--bg)] p-2.5 font-mono-num text-xs text-[var(--text-primary)]">
{`curl -s "${SITE_URL}/api/v1/signals?type=all&limit=15"`}
                </pre>
              </div>
            </div>
          </section>

          <section>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              3. Model Context Protocol (MCP) Server
            </h2>
            <p className="mt-2">
              Connect Claude Desktop, Cursor, or any Streamable HTTP MCP client directly to <code className="font-mono-num text-xs text-[var(--text-primary)]">{SITE_URL}/api/mcp</code>. Available tools: <code className="font-mono-num text-xs">amber_get_company</code>, <code className="font-mono-num text-xs">amber_screen_companies</code>, <code className="font-mono-num text-xs">amber_get_lenses</code>, <code className="font-mono-num text-xs">amber_compare_companies</code>, <code className="font-mono-num text-xs">amber_get_sector_benchmarks</code>, and <code className="font-mono-num text-xs">amber_get_recent_signals</code>.
            </p>
            <pre className="mt-3 overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 font-mono-num text-xs text-[var(--text-primary)]">
{`{
  "mcpServers": {
    "amber": {
      "url": "${SITE_URL}/api/mcp"
    }
  }
}`}
            </pre>
          </section>

          <section id="errors">
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              4. Rate Limits, Versioning &amp; Errors
            </h2>
            <ul className="mt-2 list-disc space-y-2 pl-5">
              <li>
                <strong className="text-[var(--text-primary)]">Rate limits:</strong> 120 requests per IP per 60-second window across public REST endpoints. Inspect <code className="font-mono-num text-xs">RateLimit-Policy</code>, <code className="font-mono-num text-xs">RateLimit</code> (<code className="font-mono-num text-xs">r</code> remaining, <code className="font-mono-num text-xs">t</code> reset seconds), and <code className="font-mono-num text-xs">Retry-After</code> on <code className="font-mono-num text-xs">429</code>.
              </li>
              <li>
                <strong className="text-[var(--text-primary)]">Versioning:</strong> Supported routes use <code className="font-mono-num text-xs">/api/v1/</code> (legacy <code className="font-mono-num text-xs">/api/public/</code> remains available). Planned retirements give ≥90 days notice via <code className="font-mono-num text-xs">Deprecation</code> (RFC 9745) and <code className="font-mono-num text-xs">Sunset</code> (RFC 8594) headers.
              </li>
              <li>
                <strong className="text-[var(--text-primary)]">Usage:</strong> Public REST endpoints, the MCP server, and client libraries are free for personal, educational, and non-commercial use. Commercial use requires written permission; see the{" "}
                <Link prefetch={false} href="/terms" className="text-[var(--amber)] hover:underline">
                  Terms of Service
                </Link>
                .
              </li>
              <li>
                <strong className="text-[var(--text-primary)]">Errors:</strong> JSON payloads with machine-readable <code className="font-mono-num text-xs">code</code>, <code className="font-mono-num text-xs">message</code>, and <code className="font-mono-num text-xs">resolution</code> fields (schemas in <code className="font-mono-num text-xs">/openapi.json</code>).
              </li>
            </ul>
          </section>
        </div>

        <div className="mt-10 border-t border-[var(--border)] pt-6 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/developers" className="mr-4 text-[var(--amber)] hover:underline">
            Developer portal
          </Link>
          <Link prefetch={false} href="/mcp" className="mr-4 text-[var(--amber)] hover:underline">
            MCP server setup
          </Link>
          <Link prefetch={false} href="/" className="text-[var(--amber)] hover:underline">
            Back to Amber
          </Link>
        </div>
      </main>
    </div>
  );
}
