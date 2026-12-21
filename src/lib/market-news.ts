import { unstable_cache } from "next/cache";
import { getFundamentalsIndex } from "@/data/repository";
import type { SearchIndexEntry } from "@/data/search-index";
import { getTrendingTickers, type TrendingTickerItem } from "@/lib/trending";
import { isQuotePageHeadline } from "./headline-quality.ts";

export type { TrendingTickerItem };

export interface HeadlineItem {
  title: string;
  link: string;
  pubDate: string;
  source: string;
  tier: 1 | 2;
  tickers: string[];
}

function decodeXml(str: string): string {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (entity, hex: string | undefined, decimal: string) => {
      const code = hex ? parseInt(hex, 16) : Number(decimal);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code) : entity;
    })
    .replace(/&apos;/g, "'")
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&rsquo;|&#8217;/g, "'")
    .replace(/&lsquo;|&#8216;/g, "'")
    .replace(/&ldquo;|&rdquo;|&#8220;|&#8221;/g, '"')
    .replace(/&mdash;|&#8212;|\u2014/g, " - ")
    .replace(/&ndash;|&#8211;/g, "-")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s*(?:&middot;|\u00b7)\s*/g, " | ")
    .trim();
}

/**
 * Curated publisher tiers to surface real financial & technology journalism
 * while filtering out SEO content farms and clickbait listicles ("investment slop").
 */
const TIER_1_PUBLISHERS: Record<string, string> = {
  reuters: "Reuters",
  "reuters.com": "Reuters",
  bloomberg: "Bloomberg",
  "bloomberg.com": "Bloomberg",
  wsj: "WSJ",
  "wsj.com": "WSJ",
  "the wall street journal": "WSJ",
  "wall street journal": "WSJ",
  "financial times": "Financial Times",
  "ft.com": "Financial Times",
  cnbc: "CNBC",
  "cnbc.com": "CNBC",
  "barron's": "Barron's",
  barrons: "Barron's",
  "barrons.com": "Barron's",
  "the new york times": "New York Times",
  "new york times": "New York Times",
  "nytimes.com": "New York Times",
  "ap news": "AP News",
  "associated press": "AP News",
  "the economist": "The Economist",
  "the information": "The Information",
};

const TIER_2_PUBLISHERS: Record<string, string> = {
  axios: "Axios",
  semafor: "Semafor",
  fortune: "Fortune",
  forbes: "Forbes",
  marketwatch: "MarketWatch",
  "business insider": "Business Insider",
  techcrunch: "TechCrunch",
  "the verge": "The Verge",
  "ars technica": "Ars Technica",
  "the guardian": "The Guardian",
  "washington post": "Washington Post",
  "the washington post": "Washington Post",
  "bbc": "BBC",
  "bbc news": "BBC",
};

const SLOP_HEADLINE_RE =
  /\b(motley fool|benzinga|zacks|insider monkey|24\/7 wall|simply wall|investorplace|gurufocus|thestreet|barchart|tipranks|seeking alpha|finbold|stocknews|schaeffer|fxempire|invezz|mitrade|1 thing|better buy|millionaire-maker|if you invested \$|a \d+-year-old with \$|no-brainer|monster stock|unstoppable .* stock to buy|stock prices? by 202[789]|stock could finish 202[67] (higher|lower)|history says that's a mistake)\b|^Prediction:|^Forget /i;

function classifyPublisher(
  rawSource: string
): { canonical: string; tier: 1 | 2 } | null {
  const key = rawSource
    .replace(/[‘’]/g, "'")
    .toLowerCase()
    .replace(/^www\./, "")
    .trim();
  if (TIER_1_PUBLISHERS[key]) {
    return { canonical: TIER_1_PUBLISHERS[key], tier: 1 };
  }
  if (TIER_2_PUBLISHERS[key]) {
    return { canonical: TIER_2_PUBLISHERS[key], tier: 2 };
  }
  return null;
}

// Tickers that are unmistakable even as standalone uppercase tokens in a headline
const UNMISTAKABLE_UPPER_TICKERS = new Set([
  "NVDA", "AAPL", "MSFT", "AMZN", "GOOGL", "GOOG", "TSLA", "PLTR", "AVGO",
  "NFLX", "AMD", "INTC", "QCOM", "ASML", "JPM", "BAC", "WFC", "AXP", "PYPL",
  "SOFI", "LLY", "ABBV", "MRNA", "VRTX", "SBUX", "CMG", "LULU", "XOM", "CVX",
  "SHEL", "ORCL", "CRWD", "PANW", "DDOG", "ADBE", "INTU", "WDAY", "HUBS",
  "DUOL", "RBLX", "RDDT", "ABNB", "BKNG", "DKNG", "CMCSA", "TMUS", "BABA",
  "MSTR", "SMCI", "CSCO", "IBM", "KLAC", "LRCX", "AMAT", "SNPS", "CDNS",
  "ANET", "FTNT", "VEEV", "CFLT", "GTLB", "TWLO", "DOCU", "OKTA", "MDB",
  "SNOW", "ZS", "MRVL", "NXPI", "MCHP", "ISRG", "DXCM", "PODD", "REGN",
  "GILD", "AMGN", "BIIB", "BMY", "SCHW", "MSCI", "SPGI", "FICO", "VRSK",
]);

const GENERIC_FIRST_WORDS = new Set([
  "american", "bank", "first", "general", "global", "international", "national",
  "united", "western", "southern", "northern", "eastern", "pacific", "atlantic",
  "central", "digital", "advanced", "applied", "public", "republic", "standard",
  "universal", "premier", "select", "choice", "crown", "royal", "imperial",
  "liberty", "freedom", "enterprise", "consolidated", "associated", "allied",
  "fidelity", "citizens", "regions", "pnc", "us", "new", "old", "east", "west",
  "north", "south", "texas", "california", "new york",
]);

const STOPWORD_BRANDS = new Set([
  "target", "gap", "visa", "block", "square", "match", "zoom", "box", "bill",
  "nice", "fast", "five", "flex", "globe", "guardant", "brown", "waters",
  "jacobs", "ball", "pool", "rollins", "loews", "popular", "ally", "discover",
  "expand", "next", "open", "real", "step", "talk", "task", "true", "unit",
  "view", "well", "work", "on", "sea", "arm", "fox", "news",
]);

const EXPLICIT_BRAND_PATTERNS: Array<[RegExp, string]> = [
  [/\bnvidia\b/i, "NVDA"],
  [/\bapple\b/i, "AAPL"],
  [/\bmicrosoft\b/i, "MSFT"],
  [/\bamazon(?:\.com)?\b/i, "AMZN"],
  [/\b(?:alphabet|google)\b/i, "GOOGL"],
  [/\b(?:meta platforms|meta's|zuckerberg)\b/i, "META"],
  [/\btesla\b/i, "TSLA"],
  [/\bpalantir\b/i, "PLTR"],
  [/\bbroadcom\b/i, "AVGO"],
  [/\bnetflix\b/i, "NFLX"],
  [/\bmicron(?:\s+technology)?\b/i, "MU"],
  [/\b(?:advanced micro devices|amd)\b/i, "AMD"],
  [/\bintel\b/i, "INTC"],
  [/\bqualcomm\b/i, "QCOM"],
  [/\barm holdings\b/i, "ARM"],
  [/\basml\b/i, "ASML"],
  [/\bjpmorgan\b/i, "JPM"],
  [/\bgoldman sachs\b/i, "GS"],
  [/\bmorgan stanley\b/i, "MS"],
  [/\bbank of america\b/i, "BAC"],
  [/\bwells fargo\b/i, "WFC"],
  [/\bblackstone\b/i, "BX"],
  [/\bkkr\b/i, "KKR"],
  [/\bamerican express\b/i, "AXP"],
  [/\bvisa(?:['’]s|\s+(?:inc|stock|shares|earnings|network|cards?|payments?|reports|announces|acquires|partners|and mastercard))\b|\bmastercard and visa\b/i, "V"],
  [/\bmastercard\b/i, "MA"],
  [/\bpaypal\b/i, "PYPL"],
  [/\bcoinbase\b/i, "COIN"],
  [/\brobinhood\b/i, "HOOD"],
  [/\bsofi\b/i, "SOFI"],
  [/\beli lilly\b/i, "LLY"],
  [/\bunitedhealth\b/i, "UNH"],
  [/\belevance(?:\s+health)?\b/i, "ELV"],
  [/\bjohnson & johnson\b/i, "JNJ"],
  [/\babbvie\b/i, "ABBV"],
  [/\bmerck\b/i, "MRK"],
  [/\bpfizer\b/i, "PFE"],
  [/\bmoderna\b/i, "MRNA"],
  [/\bvertex pharmaceuticals\b/i, "VRTX"],
  [/\bhims & hers\b/i, "HIMS"],
  [/\bcostco\b/i, "COST"],
  [/\bwalmart\b/i, "WMT"],
  [/\bhome depot\b/i, "HD"],
  [/\blowe's\b/i, "LOW"],
  [/\btarget(?:\s+corp|\s+stock|\s+shares|\s+stores|\s+earnings)\b/i, "TGT"],
  [/\btjx(?:\s+companies)?\b/i, "TJX"],
  [/\bmcdonald's\b/i, "MCD"],
  [/\bstarbucks\b/i, "SBUX"],
  [/\bchipotle\b/i, "CMG"],
  [/\bcava(?:\s+group|\s+stock|\s+shares)?\b/i, "CAVA"],
  [/\bnike\b/i, "NKE"],
  [/\blululemon\b/i, "LULU"],
  [/\bcoca-cola\b/i, "KO"],
  [/\bpepsico\b/i, "PEP"],
  [/\bprocter & gamble\b/i, "PG"],
  [/\bexxon(?:\s*mobil)?\b/i, "XOM"],
  [/\bchevron\b/i, "CVX"],
  [/\bconocophillips\b/i, "COP"],
  [/\bshell(?:\s+plc|\s+stock|\s+shares|\s+oil)\b/i, "SHEL"],
  [/\bge vernova\b/i, "GEV"],
  [/\bvistra(?:\s+energy|\s+corp|\s+stock|\s+shares)?\b/i, "VST"],
  [/\bconstellation energy\b/i, "CEG"],
  [/\boracle\b/i, "ORCL"],
  [/\bsalesforce\b/i, "CRM"],
  [/\bsnowflake\b/i, "SNOW"],
  [/\bshopify\b/i, "SHOP"],
  [/\bcrowdstrike\b/i, "CRWD"],
  [/\bpalo alto networks\b/i, "PANW"],
  [/\bzscaler\b/i, "ZS"],
  [/\bcloudflare\b/i, "NET"],
  [/\bdatadog\b/i, "DDOG"],
  [/\bservicenow\b/i, "NOW"],
  [/\badobe\b/i, "ADBE"],
  [/\bintuit\b/i, "INTU"],
  [/\bworkday\b/i, "WDAY"],
  [/\batlassian\b/i, "TEAM"],
  [/\bhubspot\b/i, "HUBS"],
  [/\bakamai\b/i, "AKAM"],
  [/\bapplovin\b/i, "APP"],
  [/\btrade desk\b/i, "TTD"],
  [/\bduolingo\b/i, "DUOL"],
  [/\broblox\b/i, "RBLX"],
  [/\bspotify\b/i, "SPOT"],
  [/\breddit\b/i, "RDDT"],
  [/\buber\b/i, "UBER"],
  [/\bdoordash\b/i, "DASH"],
  [/\bairbnb\b/i, "ABNB"],
  [/\bbooking holdings\b/i, "BKNG"],
  [/\bdraftkings\b/i, "DKNG"],
  [/\b(?:walt\s+)?disney\b/i, "DIS"],
  [/\bcomcast\b/i, "CMCSA"],
  [/\bt-mobile\b/i, "TMUS"],
  [/\bverizon\b/i, "VZ"],
  [/\bat&t\b/i, "T"],
  [/\bboeing\b/i, "BA"],
  [/\bcaterpillar\b/i, "CAT"],
  [/\beaton(?:\s+corp)?\b/i, "ETN"],
  [/\bdeere(?:\s+&\s+co)?|\bjohn deere\b/i, "DE"],
  [/\balibaba\b/i, "BABA"],
  [/\bmicrostrategy\b/i, "MSTR"],
  [/\bsuper micro\b/i, "SMCI"],
  [/\bcisco\b/i, "CSCO"],
  [/\bibm\b/i, "IBM"],
  [/\bdell(?:\s+technologies)?\b/i, "DELL"],
  [/\bsandisk\b/i, "SNDK"],
  [/\bwestern digital\b/i, "WDC"],
  [/\bseagate\b/i, "STX"],
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractBrandPhrase(rawName: string): string {
  const stripped = rawName
    .replace(
      /\b(Inc\.?|Corp\.?|Corporation|Company|Co\.?|Holdings?|Group|PLC|plc|Ltd\.?|Limited|N\.V\.|S\.A\.|S\.A\.B\. de C\.V\.|SE|LP|LLC|A\/S|Technologies|Technology|Pharmaceuticals|Therapeutics|Biosciences|International|Enterprises|Systems|Networks|Solutions|Platforms|Laboratories|Brands|Resources|Energy|Partners)\b/gi,
      " "
    )
    .replace(/[.,/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const words = stripped.split(" ").filter(Boolean);
  if (words.length === 0) return rawName;
  if (words.length >= 2 && GENERIC_FIRST_WORDS.has(words[0].toLowerCase())) {
    return `${words[0]} ${words[1]}`;
  }
  return words[0];
}

function buildBrandMatcher(entries: readonly SearchIndexEntry[], byTicker: ReadonlyMap<string, SearchIndexEntry>) {
  const explicit = EXPLICIT_BRAND_PATTERNS.filter(([, ticker]) => byTicker.has(ticker));
  const covered = new Set(explicit.map(([, ticker]) => ticker));
  const byWord = new Map<string, number[]>();
  const phrases: Array<[RegExp, number]> = [];

  for (const [index, entry] of entries.entries()) {
    if (covered.has(entry.ticker)) continue;
    const phrase = extractBrandPhrase(entry.name);
    const key = phrase.toLowerCase();
    if (phrase.length < 4 || STOPWORD_BRANDS.has(key)) continue;
    if (/^\w+$/.test(phrase)) {
      const indices = byWord.get(key);
      if (indices) indices.push(index);
      else byWord.set(key, [index]);
    } else {
      phrases.push([new RegExp(`\\b${escapeRegex(phrase)}\\b`, "i"), index]);
    }
  }

  return (title: string) => {
    const matched = new Set<string>();
    for (const [pattern, ticker] of explicit) {
      if (pattern.test(title)) matched.add(ticker);
    }
    const indices: number[] = [];
    for (const word of title.match(/\w+/g) ?? []) {
      const found = byWord.get(word.toLowerCase());
      if (found) indices.push(...found);
    }
    for (const [pattern, index] of phrases) {
      if (pattern.test(title)) indices.push(index);
    }
    // Ticker chips use universe order even when the headline names companies in a different order.
    for (const index of indices.sort((a, b) => a - b)) matched.add(entries[index].ticker);
    return matched;
  };
}

function detectTickersInHeadline(
  title: string,
  validTickers: ReadonlyMap<string, SearchIndexEntry>,
  matchBrands: ReturnType<typeof buildBrandMatcher>,
): string[] {
  // Match publisher typography without changing the headline shown in the wire.
  const matched = matchBrands(title.replace(/[‘’]/g, "'"));

  // A company name at the end of a headline ("FTC sues Visa") needs no financial suffix.
  if (validTickers.has("V") && /\bVisa\b/.test(title) &&
      !/\b(?:immigration|immigrant|passports?|permits?|consulate|visas|(?:student|tourist|work|travel|worker|H-1B) visa|visa (?:applications?|requirements?|fees?|holders?|rules|program|policy))\b/i.test(title)) {
    matched.add("V");
  }

  // 2. Match explicit ticker notation: $NVDA, (NVDA), (NASDAQ: NVDA), (NVDA.O), or "TICKER Stock / Shares"
  const explicitNotation = title.matchAll(
    /(?:\$([A-Z]{1,5})\b|\((?:NASDAQ|NYSE|AMEX)?\s*:?\s*([A-Z]{1,5})(?:\.[A-Z])?\)|\b([A-Z]{2,5})\s+(?:[Ss]tock|[Ss]hares|STOCK|SHARES)\b)/g
  );
  for (const m of explicitNotation) {
    const sym = (m[1] || m[2] || m[3] || "").toUpperCase();
    const norm = sym === "GOOG" ? "GOOGL" : sym;
    if (validTickers.has(norm)) matched.add(norm);
  }

  // 3. Match comma-separated ticker lists at the start of a headline
  const leadingListMatch = title.match(
    /^([A-Z]{2,5}(?:\s*,\s*[A-Z]{2,5})+)\b/
  );
  if (leadingListMatch) {
    for (const rawSym of leadingListMatch[1].split(",")) {
      const sym = rawSym.trim();
      const norm = sym === "GOOG" ? "GOOGL" : sym;
      if (validTickers.has(norm)) matched.add(norm);
    }
  }

  // 4. Match unmistakable multi-letter tickers (e.g. NVDA, MSFT, TSLA, PLTR)
  const upperTokens = title.match(/\b[A-Z]{3,5}\b/g) ?? [];
  for (const tok of upperTokens) {
    const norm = tok === "GOOG" ? "GOOGL" : tok;
    if (UNMISTAKABLE_UPPER_TICKERS.has(norm) && validTickers.has(norm)) {
      matched.add(norm);
    }
  }

  return [...matched];
}

async function fetchCuratedGoogleNewsBatch(
  tickers: string[],
  byTicker: Map<string, SearchIndexEntry>,
  matchBrands: ReturnType<typeof buildBrandMatcher>
): Promise<HeadlineItem[] | null> {
  const requestedSet = new Set(tickers);
  try {
    const terms = tickers.slice(0, 6).map((t) => {
      const entry = byTicker.get(t);
      const brand = entry ? extractBrandPhrase(entry.name) : "";
      if (brand && brand.length >= 4 && brand.toLowerCase() !== t.toLowerCase()) {
        return `"${brand}"`;
      }
      return `${t} stock`;
    });
    const whenWindow = tickers.length <= 2 ? "when:14d" : "when:4d";
    const query = `(${terms.join(" OR ")}) (stock OR shares OR earnings OR revenue OR chip OR cloud OR AI) ${whenWindow}`;
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(
      query
    )}&hl=en-US&gl=US&ceid=US:en`;

    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)" },
      signal: AbortSignal.timeout(8000),
      // Do not write raw Google News XML into Vercel's ISR Data Cache every 15m;
      // /api/watchlist-news caches the parsed JSON on the CDN and getCachedMarketNews
      // caches the small parsed market payload in unstable_cache.
      cache: "no-store",
    });
    if (!res.ok) return null;
    const xml = await res.text();
    if (!/<channel[\s/>]/i.test(xml)) return null;
    const out: HeadlineItem[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let match: RegExpExecArray | null;

    while (out.length < 24 && (match = itemRegex.exec(xml)) !== null) {
      const block = match[1];
      const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
      if (!sourceMatch) continue;
      const rawSource = decodeXml(sourceMatch[1]);
      const pub = classifyPublisher(rawSource);
      if (!pub || SLOP_HEADLINE_RE.test(rawSource)) continue;

      // Strip trailing " - Publisher Name" and "Exclusive | " prefixes
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
      if (!titleMatch) continue;
      let title = decodeXml(titleMatch[1]);
      const suffix = title.match(/\s+-\s+([^-]+)$/);
      if (suffix && classifyPublisher(suffix[1])?.canonical === pub.canonical) {
        title = title.slice(0, suffix.index).trim();
      }
      title = title.replace(/^(?:Exclusive|FirstFT|Essay)\s*[|:]\s*/i, "").trim();

      if (!title || SLOP_HEADLINE_RE.test(title) || isQuotePageHeadline(title)) continue;

      const detected = detectTickersInHeadline(title, byTicker, matchBrands);
      const relevant = detected.filter((t) => requestedSet.has(t));
      if (relevant.length === 0) continue;

      const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
      const link = linkMatch ? decodeXml(linkMatch[1]) : "";
      if (!link) continue;
      const dateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
      out.push({
        title,
        link,
        pubDate: dateMatch ? decodeXml(dateMatch[1]) : "",
        source: pub.canonical,
        tier: pub.tier,
        tickers: [...relevant, ...detected.filter(t => !requestedSet.has(t))].slice(0, 4),
      });
    }
    return out;
  } catch {
    return null;
  }
}

export async function fetchCuratedNews(rawTickers?: string | null): Promise<{
  items: HeadlineItem[];
  trending: TrendingTickerItem[];
  fetchedAt: number;
}> {
  const entries = await getFundamentalsIndex();
  const byTicker = new Map(entries.map((e) => [e.ticker, e]));
  const trendingPromise = getTrendingTickers(entries);

  let targetTickers: string[];
  if (rawTickers && rawTickers.trim().length > 0) {
    targetTickers = [
      ...new Set(
        rawTickers
          .split(",")
          .map((t) => t.trim().toUpperCase())
          .filter((t) => byTicker.has(t))
      ),
    ]
      .sort()
      .slice(0, 18);
  } else {
    const trendingSyms = (await trendingPromise).map((t) => t.ticker);
    const core = [
      "NVDA",
      "AAPL",
      "MSFT",
      "AMZN",
      "GOOGL",
      "META",
      "TSLA",
      "PLTR",
      "AMD",
      "AVGO",
      "JPM",
      "LLY",
      "NFLX",
      "WMT",
      "COST",
      "BA",
    ];
    targetTickers = [...new Set([...trendingSyms, ...core])].slice(0, 18);
  }

  if (targetTickers.length === 0) {
    return { items: [], trending: await trendingPromise, fetchedAt: Date.now() };
  }

  // Split into 3 parallel 6-ticker batches so Google News returns broad coverage across all companies
  const matchBrands = buildBrandMatcher(entries, byTicker);
  const batches = [targetTickers.slice(0, 6), targetTickers.slice(6, 12), targetTickers.slice(12, 18)];
  const [trending, results] = await Promise.all([
    trendingPromise,
    Promise.all(batches.filter(batch => batch.length > 0)
      .map(batch => fetchCuratedGoogleNewsBatch(batch, byTicker, matchBrands))),
  ]);
  const available = results.filter(batch => batch !== null);
  if (!available.length) throw new Error("Market headlines are temporarily unavailable.");

  // Sort by Tier-1 authority + recency
  const now = Date.now();
  function score(item: HeadlineItem) {
    const published = Date.parse(item.pubDate);
    if (!Number.isFinite(published)) return -Infinity;
    const ageHours = Math.max(0, (now - published) / 3600000);
    return (item.tier === 1 ? 18 : 0) - ageHours;
  }
  const ranked = available.flat()
    .map(item => ({ item, score: score(item) }))
    .sort((a, b) => b.score - a.score);

  const seenKeys = new Set<string>();
  const primary: HeadlineItem[] = [];
  const overflow: HeadlineItem[] = [];
  const undated: HeadlineItem[] = [];
  const countByTicker = new Map<string, number>();
  const singleTicker = targetTickers.length === 1;
  const limit = singleTicker ? 16 : 17;

  for (const { item, score } of ranked) {
    const key = item.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    // Keep the first five multi-company stories diverse and use undated items last.
    if (!singleTicker) {
      if (score === -Infinity) {
        undated.push(item);
        continue;
      }
      const ticker = item.tickers[0] ?? "MARKET";
      const count = countByTicker.get(ticker) ?? 0;
      if (count >= (primary.length < 5 ? 1 : 2)) {
        overflow.push(item);
        continue;
      }
      countByTicker.set(ticker, count + 1);
    }
    primary.push(item);
    if (primary.length === limit) return { items: primary, trending, fetchedAt: now };
  }
  return { items: primary.concat(overflow, undated).slice(0, limit), trending, fetchedAt: now };
}

export const getCachedMarketNews = unstable_cache(
  async () => fetchCuratedNews(null),
  ["amber-market-news-v3"],
  { revalidate: 14400, tags: ["trending", "companies"] }
);

// Longer-TTL snapshot for /feed SSR so the 768 KB page does not inherit the 4h
// revalidation window; SignalFeed refreshes headlines client-side from CDN-cached
// /api/watchlist-news?scope=market whenever initialHeadlinesFetchedAt is >4h old.
export const getCachedMarketNewsForFeed = unstable_cache(
  async () => fetchCuratedNews(null),
  ["amber-market-news-feed-v1"],
  { revalidate: 604800, tags: ["trending", "companies"] }
);
