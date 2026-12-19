import type { Metadata, Viewport } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import { SITE_NAME, SITE_TAGLINE, SITE_URL } from "@/lib/site";
import { AMBER_HOME_TITLE, AMBER_PRODUCT_TERMS } from "@/lib/agent-readiness";
import { Suspense } from "react";
import { Analytics } from "@vercel/analytics/next";
import NavigationFeedback from "@/components/NavigationFeedback";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "optional",
  preload: true,
  adjustFontFallback: true,
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "optional",
  preload: true,
  adjustFontFallback: true,
});

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem("amber-theme");if(t==="light"||t==="dark"){document.documentElement.dataset.theme=t;}}catch(e){}})();`;

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: AMBER_HOME_TITLE,
    template: `%s | ${SITE_NAME}`,
  },
  description: SITE_TAGLINE,
  alternates: {
    types: {
      "application/rss+xml": `${SITE_URL}/feed.xml`,
    },
  },
  openGraph: {
    type: "website",
    siteName: SITE_NAME,
    title: AMBER_HOME_TITLE,
    description: SITE_TAGLINE,
    url: SITE_URL,
  },
  twitter: {
    card: "summary_large_image",
    title: AMBER_HOME_TITLE,
    description: SITE_TAGLINE,
  },
};

const structuredDataNodes = [
  {
    "@type": "SoftwareApplication",
    name: SITE_NAME,
    applicationCategory: "FinanceApplication",
    operatingSystem: "Web",
    url: SITE_URL,
    description: SITE_TAGLINE,
    keywords: AMBER_PRODUCT_TERMS,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  },
  {
    "@type": "WebSite",
    name: SITE_NAME,
    url: SITE_URL,
    description: SITE_TAGLINE,
    potentialAction: {
      "@type": "SearchAction",
      target: `${SITE_URL}/?q={search_term_string}`,
      "query-input": "required name=search_term_string",
    },
  },
  {
    "@type": "Organization",
    name: SITE_NAME,
    url: SITE_URL,
    description: SITE_TAGLINE,
    sameAs: ["https://github.com/Talyen/amber"],
    contactPoint: {
      "@type": "ContactPoint",
      email: "research@amberstocks.com",
      contactType: "customer support",
      url: `${SITE_URL}/contact`,
    },
  },
];

// No color-scheme meta: it would follow the system setting, not the theme toggle.
// globals.css sets color-scheme on <html>, including the manual light/dark override.
// One object with a shared @context and an @graph: readers that expect a single JSON-LD object
// (some browser extensions) throw on a top-level array.
const structuredDataJsonLd = { "@context": "https://schema.org", "@graph": structuredDataNodes };

export const viewport: Viewport = {};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen antialiased selection:bg-[var(--amber-soft)] selection:text-[var(--amber)]">
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredDataJsonLd) }}
        />
        <Suspense fallback={null}>
          <NavigationFeedback />
        </Suspense>
        {children}
        <Analytics />
      </body>
    </html>
  );
}
