import { SITE_URL } from "./site.ts";

export const INDEXNOW_KEY = "7b4e9a2c1f6d8035a4c2e9b1d7f0638a";
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/IndexNow";
export const INDEXNOW_MAX_URLS = 10_000;

export interface IndexNowPayload {
  host: string;
  key: string;
  keyLocation: string;
  urlList: string[];
}

export function buildIndexNowPayload(
  pathsOrUrls: readonly string[],
  siteUrl: string = SITE_URL,
  key: string = INDEXNOW_KEY,
): IndexNowPayload {
  const origin = new URL(siteUrl);
  const seen = new Set<string>();
  const urlList: string[] = [];

  for (const raw of pathsOrUrls) {
    if (!raw) continue;
    let parsed: URL;
    try {
      parsed = raw.startsWith("http://") || raw.startsWith("https://")
        ? new URL(raw)
        : new URL(raw.startsWith("/") ? raw : `/${raw}`, origin);
    } catch {
      continue;
    }
    if (parsed.host !== origin.host) continue;
    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    urlList.push(normalized);
    if (urlList.length >= INDEXNOW_MAX_URLS) break;
  }

  return {
    host: origin.host,
    key,
    keyLocation: `${origin.origin}/${key}.txt`,
    urlList,
  };
}
