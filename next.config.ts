import type { NextConfig } from "next";
import { AGENT_DISCOVERY_LINKS } from "./src/lib/agent-readiness";

const browserFixture = process.env.AMBER_BROWSER_TEST_DATABASE_URL;

const nextConfig: NextConfig = {
  // Only the offline Playwright build uses synthetic quote dates.
  ...(process.env.AMBER_BROWSER_FIXTURE_BUILD === "1" && !process.env.VERCEL && {
    env: { AMBER_OFFLINE_BROWSER_BUILD: "1" },
    // CI runs `pnpm lint` and `pnpm typecheck` separately; skip duplicating them in the fixture build.
    eslint: { ignoreDuringBuilds: true },
    typescript: { ignoreBuildErrors: true },
    webpack(config, { webpack }) {
      config.plugins.push(new webpack.NormalModuleReplacementPlugin(
        /^@\/data\/generated\/companies\.json$/,
        require.resolve("./tests/browser/scenario-companies.ts"),
      ));
      return config;
    },
  }),
  reactStrictMode: true,
  devIndicators: false,
  images: {
    unoptimized: true,
  },
  experimental: {
    // Revisited pages come from the client router cache with no refetch: smoothness
    // outranks freshness here, and server data only changes daily or weekly anyway.
    staleTimes: {
      dynamic: 300,
      static: 3600,
    },
    ...(browserFixture && {
      fetchCacheKeyPrefix: new URL(browserFixture).pathname,
      isrFlushToDisk: false,
    }),
  },
  async headers() {
    return [
      {
        source: "/embed/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors *",
          },
        ],
      },
      {
        source: "/",
        headers: [{ key: "Link", value: AGENT_DISCOVERY_LINKS }],
      },
      {
        source: "/:section(sectors|lenses|rankings|reverse-dcf-calculator|compare|feed|docs|developers|mcp)",
        headers: [{ key: "Link", value: AGENT_DISCOVERY_LINKS }],
      },
      {
        source: "/:section(sectors|lenses|rankings|compare|feed|docs|developers|mcp)/:path*",
        headers: [{ key: "Link", value: AGENT_DISCOVERY_LINKS }],
      },
      {
        source: "/lenses/:lens([a-z0-9-]{1,40})",
        headers: [
          {
            key: "Link",
            // Next reads `?` after a param as "optional"; the second `?` is the literal query mark.
            value: `${AGENT_DISCOVERY_LINKS}, </api/public/lenses/:lens??format=markdown>; rel="alternate"; type="text/markdown"`,
          },
        ],
      },
      {
        source: "/sectors/:slug([a-z0-9-]{1,80})",
        headers: [
          {
            key: "Link",
            // Next reads `?` after a param as "optional"; the second `?` is the literal query mark.
            value: `${AGENT_DISCOVERY_LINKS}, </api/public/sectors/:slug??format=markdown>; rel="alternate"; type="text/markdown"`,
          },
        ],
      },
      {
        source: "/t/:ticker([A-Za-z0-9.-]{1,10})",
        headers: [
          {
            key: "Link",
            // Next reads `?` after a param as "optional"; the second `?` is the literal query mark.
            value: `${AGENT_DISCOVERY_LINKS}, </api/public/t/:ticker??format=markdown>; rel="alternate"; type="text/markdown"`,
          },
        ],
      },
      {
        source: "/t/:ticker([A-Za-z0-9.-]{1,10})/:view(sbc|valuation|filings)",
        headers: [
          {
            key: "Link",
            // Next reads `?` after a param as "optional"; the second `?` is the literal query mark.
            value: `${AGENT_DISCOVERY_LINKS}, </api/public/t/:ticker??format=markdown>; rel="alternate"; type="text/markdown"`,
          },
        ],
      },
    ];
  },
  async rewrites() {
    return {
      fallback: [{
        source: "/:path*",
        has: [{ type: "header", key: "x-amber-markdown-fallback", value: "1" }],
        destination: "/agent-not-found",
      }],
    };
  },
};

export default nextConfig;
