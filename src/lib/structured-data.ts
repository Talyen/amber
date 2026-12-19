import { SITE_NAME, SITE_URL } from "./site.ts";

export interface BreadcrumbItem {
  name: string;
  path: string;
}

export function buildBreadcrumbJsonLd(items: readonly BreadcrumbItem[]) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: item.path.startsWith("http") ? item.path : `${SITE_URL}${item.path}`,
    })),
  };
}

export interface DatasetDistribution {
  encodingFormat: "application/json" | "text/csv" | "text/markdown";
  contentUrl: string;
}

export interface DatasetJsonLdInput {
  name: string;
  description: string;
  url: string;
  keywords?: readonly string[];
  distributions?: readonly DatasetDistribution[];
  dateModified?: string;
}

export function buildDatasetJsonLd(input: DatasetJsonLdInput) {
  return {
    "@type": "Dataset",
    name: input.name,
    description: input.description,
    url: input.url.startsWith("http") ? input.url : `${SITE_URL}${input.url}`,
    creator: {
      "@type": "Organization",
      name: SITE_NAME,
      url: SITE_URL,
    },
    isAccessibleForFree: true,
    license: `${SITE_URL}/terms`,
    ...(input.dateModified ? { dateModified: input.dateModified } : {}),
    ...(input.keywords?.length ? { keywords: [...input.keywords] } : {}),
    ...(input.distributions?.length
      ? {
          distribution: input.distributions.map((dist) => ({
            "@type": "DataDownload",
            encodingFormat: dist.encodingFormat,
            contentUrl: dist.contentUrl.startsWith("http")
              ? dist.contentUrl
              : `${SITE_URL}${dist.contentUrl}`,
          })),
        }
      : {}),
  };
}
