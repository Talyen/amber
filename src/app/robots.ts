import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: ["SemrushBot", "AhrefsBot", "SERankingBacklinksBot", "MJ12bot", "DotBot"],
        disallow: "/",
      },
      {
        userAgent: [
          "Twitterbot",
          "facebookexternalhit",
          "Slackbot",
          "Discordbot",
          "LinkedInBot",
          "WhatsApp",
          "Applebot",
        ],
        allow: "/",
      },
      {
        userAgent: "*",
        allow: ["/", "/api/v1/", "/api/public/", "/api/mcp"],
        disallow: ["/api/", "/settings", "/*/opengraph-image"],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
