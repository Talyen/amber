import { SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

const apiCatalog = {
  linkset: [
    {
      anchor: `${SITE_URL}/api/v1`,
      "service-desc": [
        {
          href: `${SITE_URL}/openapi.json`,
          type: "application/openapi+json",
        },
      ],
      "service-doc": [
        {
          href: `${SITE_URL}/docs`,
          type: "text/html",
        },
      ],
      describedby: [
        {
          href: `${SITE_URL}/llms.txt`,
          type: "text/markdown",
        },
      ],
    },
    {
      anchor: `${SITE_URL}/api/mcp`,
      "service-desc": [
        {
          href: `${SITE_URL}/.well-known/mcp/server-card.json`,
          type: "application/json",
        },
      ],
      "service-doc": [
        {
          href: `${SITE_URL}/mcp`,
          type: "text/html",
        },
      ],
    },
  ],
};

export function GET() {
  return new Response(JSON.stringify(apiCatalog, null, 2), {
    headers: {
      "Content-Type": 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"; charset=utf-8',
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, s-maxage=86400",
    },
  });
}
