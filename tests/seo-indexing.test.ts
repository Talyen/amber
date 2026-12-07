import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { canonicalComparisonSlug, POPULAR_COMPARE_SLUGS } from "../src/lib/compare.ts";
import { ESTABLISHED_COMPARISON_SLUGS } from "../src/lib/established-comparison-slugs.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

function walkFiles(dir: string, predicate: (file: string) => boolean): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate));
    } else if (predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

test("all popular and established comparison slugs resolve to themselves without redirecting", () => {
  for (const slug of POPULAR_COMPARE_SLUGS) {
    const tickers = slug.split("-vs-");
    assert.equal(canonicalComparisonSlug(tickers), slug, `POPULAR_COMPARE_SLUGS entry ${slug} is not canonical`);
  }
  const popularPairs = new Set(POPULAR_COMPARE_SLUGS.map((slug) => slug.split("-vs-").sort().join("-vs-")));
  for (const slug of ESTABLISHED_COMPARISON_SLUGS) {
    const tickers = slug.split("-vs-");
    const pairKey = [...tickers].sort().join("-vs-");
    if (popularPairs.has(pairKey)) continue;
    assert.equal(canonicalComparisonSlug(tickers), slug, `ESTABLISHED_COMPARISON_SLUGS entry ${slug} is not canonical`);
  }
});

test("every indexable public page declares canonical metadata", () => {
  const exempt = new Set([
    "src/app/embed/[ticker]/page.tsx",
    "src/app/filings/page.tsx",
    "src/app/settings/page.tsx",
  ]);
  const pages = walkFiles(path.join(ROOT, "src/app"), (file) => file.endsWith("/page.tsx"));
  for (const file of pages) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    if (exempt.has(rel)) continue;
    const source = fs.readFileSync(file, "utf8");
    const hasCanonical = source.includes("canonical") || source.includes("buildTickerMetadata");
    assert.ok(hasCanonical, `${rel} is missing canonical metadata`);
  }
});

function extractLinkOpeningTags(source: string): string[] {
  const tags: string[] = [];
  let idx = 0;
  while ((idx = source.indexOf("<Link", idx)) !== -1) {
    const nextChar = source[idx + 5];
    if (nextChar && !/[\s>]/.test(nextChar)) {
      idx += 5;
      continue;
    }
    let braceDepth = 0;
    let end = idx + 5;
    while (end < source.length) {
      const ch = source[end];
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === ">" && braceDepth === 0) {
        end += 1;
        break;
      }
      end += 1;
    }
    tags.push(source.slice(idx, end));
    idx = end;
  }
  return tags;
}

test("internal JSX links with query parameters are marked rel=nofollow", () => {
  const files = walkFiles(path.join(ROOT, "src"), (file) => file.endsWith(".tsx"));
  const queryHrefRe = /href=\{`[^`]*\?(?:add|t|tab)=/;

  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const source = fs.readFileSync(file, "utf8");
    for (const tag of extractLinkOpeningTags(source)) {
      if (!queryHrefRe.test(tag)) continue;
      assert.ok(
        tag.includes('rel="nofollow"') || tag.includes('"nofollow"'),
        `${rel} has a query-param <Link> without rel="nofollow": ${tag.replace(/\s+/g, " ").slice(0, 120)}`
      );
    }
  }
});
