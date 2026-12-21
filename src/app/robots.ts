import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: [
          "SemrushBot",
          "AhrefsBot",
          "SERankingBacklinksBot",
          "MJ12bot",
          "DotBot",
          "Bytespider",
          "PetalBot",
          "BLEXBot",
          "DataForSeoBot",
          "Barkrowler",
        ],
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
        allow: ["/", "/api/v1/", "/api/public/", "/api/mcp", "/api/badge/"],
        disallow: ["/api/", "/settings", "/embed/", "/t/*/feed.xml"],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
