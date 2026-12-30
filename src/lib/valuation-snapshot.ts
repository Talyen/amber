import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type bundledOperatingJson from "../data/generated/operating-valuation-universe.json";
import type bundledBanksJson from "../data/generated/bank-valuations.json";
import { valueBank } from "./bank-valuation/model.ts";
import { valueReit } from "./valuation-models/reit-model.ts";
import type { OfficialValuation } from "./official-valuation.ts";

import type { MaterialAcquisition } from "./operating-valuation/company-shadow.ts";
import { shocks, type SensitivityEffect } from "./operating-valuation/sensitivities.ts";

const snapshotUrl = "https://raw.githubusercontent.com/Talyen/amber/valuation-data/latest.json";

export type ValuationSnapshot = {
  schemaVersion: 1;
  operating: Omit<typeof bundledOperatingJson, "valued"> & {
    valued: (typeof bundledOperatingJson.valued[number] & {
      sensitivityEffects?: SensitivityEffect[];
      materialAcquisition?: MaterialAcquisition;
    })[];
  };
  bank: typeof bundledBanksJson;
  reit?: {
    schemaVersion: 1;
    sourceSha256: string;
    valuations: OfficialValuation[];
    unavailable: OfficialValuation[];
  };
};

type ValuationPublication = { digest: string; etag: string | null; snapshot: ValuationSnapshot };

let bundledOperatingBaseline: { formationSession: string; minValuedCount: number } | undefined;
function getBundledOperatingBaseline() {
  if (!bundledOperatingBaseline) {
    const parsed = JSON.parse(
      readFileSync(join(process.cwd(), "src/data/generated/operating-valuation-universe.json"), "utf8"),
    ) as Pick<typeof bundledOperatingJson, "formationSession" | "valued">;
    bundledOperatingBaseline = {
      formationSession: parsed.formationSession,
      minValuedCount: Math.floor(parsed.valued.length * 0.75),
    };
  }
  return bundledOperatingBaseline;
}

// publicationStamp() invalidates warm instances immediately after a valuation-snapshot
// purge, so a long memory TTL avoids re-reading and re-validating the ~1.5 MB snapshot
// every few minutes when nothing has changed.
const SNAPSHOT_MEMORY_TTL_MS = 6 * 60 * 60 * 1000;
const SNAPSHOT_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

let lastVerified: ValuationPublication | undefined;
let nextAttempt = 0;
let pending: Promise<ValuationPublication | null> | undefined;
let pendingStamp: string | null = null;
let verifiedStamp: string | null = null;

/**
 * Tag the page being rendered and identify the current publication. A copy held in memory
 * skips the tagged fetch, so without this read the page would never be purged. The stamp
 * changes after each purge, which tells every warm server that its copy is old.
 */
async function publicationStamp(): Promise<string | null> {
  const cache = await import("next/cache").catch(() => null);
  if (!cache) return null;
  return cache.unstable_cache(async () => randomUUID(), ["valuation-publication-stamp"], {
    revalidate: 604800, tags: ["valuation-snapshot"],
  })();
}

export function clearValuationSnapshotMemoryCache() {
  nextAttempt = 0;
}

/** Validate the complete snapshot before any product surface can use it. */
export function validateValuationSnapshot(value: unknown): ValuationSnapshot {
  const close = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1, Math.abs(b)) * 1e-10;
  const snapshot = value as ValuationSnapshot;
  if (snapshot?.schemaVersion !== 1 || snapshot.operating?.schemaVersion !== 1 || snapshot.bank?.schemaVersion !== 1) {
    throw new Error("Unsupported valuation snapshot.");
  }
  const book = snapshot.operating;
  const baseline = getBundledOperatingBaseline();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(book.formationSession) || book.formationSession < baseline.formationSession ||
      !book.cutoffUtc.startsWith(book.formationSession) || !Number.isFinite(Date.parse(book.cutoffUtc)) ||
      Date.parse(book.cutoffUtc) > Date.now() || !Array.isArray(book.valued) || !Array.isArray(book.withheld) ||
      book.valued.length < baseline.minValuedCount ||
      ![book.inputSha256, book.snapshotSha256].every((item) => /^[a-f0-9]{64}$/.test(item)) ||
      !(book.benchmarkRate > -1 && book.minimumDiscount > 0 && book.minimumDiscount < 1)) {
    throw new Error("Invalid or incomplete operating valuation snapshot.");
  }
  const identities = new Set<string>();
  const operatingTickers = new Set<string>();
  for (const row of [...book.valued, ...book.withheld]) {
    const id = `${row.ticker}/${row.issuerId}`;
    if (!/^[A-Z0-9.-]+$/.test(row.ticker) || identities.has(id) || operatingTickers.has(row.ticker)) throw new Error("Invalid valuation identity.");
    identities.add(id);
    operatingTickers.add(row.ticker);
    if ("reason" in row) {
      if (row.status !== "withheld" || typeof row.reason !== "string" || !row.reason) throw new Error("Missing valuation explanation.");
      continue;
    }
    if (row.status !== "valued" || !/^\d{10}$/.test(row.issuerId) || !(row.formationPriceUsdPerShare > 0) ||
        !(row.capitalizationUsd > 0) || !Number.isFinite(Date.parse(row.filingAcceptedAt)) ||
        Date.parse(row.filingAcceptedAt) > Date.parse(book.cutoffUtc) ||
        !Array.isArray(row.targets) || row.targets.map((target) => target.years).join(",") !== "3,5,7") {
      throw new Error("Invalid valuation inputs.");
    }
    const effects = row.sensitivityEffects;
    if (effects !== undefined && (!Array.isArray(effects) || !effects.length || effects.length > shocks.length ||
        new Set(effects.map(effect => effect.assumption)).size !== effects.length ||
        effects.some((effect, i) => !shocks.some(name => name === effect.assumption) ||
          !Number.isFinite(effect.changeUsdPerShare) || (i > 0 && Math.abs(effect.changeUsdPerShare) > Math.abs(effects[i-1].changeUsdPerShare))))) {
      throw new Error("Invalid operating valuation sensitivity.");
    }
    const acquisition = row.materialAcquisition;
    if (acquisition !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(acquisition?.from) &&
        acquisition.from < acquisition.through && acquisition.through === row.filingPeriodEnd &&
        (acquisition.proFormaGrowth === undefined || acquisition.proFormaGrowth > -1))) {
      throw new Error("Invalid acquisition evidence.");
    }
    for (const target of row.targets) {
      const current = target.futureUsdPerShare / (1 + book.benchmarkRate) ** target.years;
      if (!(target.futureUsdPerShare > 0) || !close(target.currentEquivalentUsdPerShare, current) ||
          !close(target.entryCeilingUsdPerShare, current * (1 - book.minimumDiscount)) ||
          !close(target.discountAtSnapshot, 1 - row.formationPriceUsdPerShare / current)) {
        throw new Error("Inconsistent valuation output.");
      }
    }
  }
  if (!Array.isArray(snapshot.bank.valuations) || !Array.isArray(snapshot.bank.unavailable)) {
    throw new Error("Invalid bank valuation snapshot.");
  }
  const bankIds = new Set<string>();
  for (const row of [...snapshot.bank.valuations, ...snapshot.bank.unavailable]) {
    const id = `${row.ticker}/${row.issuerId}`;
    if (!/^[A-Z0-9.-]+$/.test(row.ticker) || !/^\d{10}$/.test(row.issuerId) || bankIds.has(id) ||
        !identities.has(id)) {
      throw new Error("Invalid bank valuation identity.");
    }
    bankIds.add(id);
    if ("fairValue" in row) {
      const estimate = valueBank(row.bank);
      const filedAt = Date.parse(row.filingAcceptedAt);
      if (row.status !== "valued" || !(row.fairValue > 0) || !(row.fiveYearTarget > 0) ||
          !(row.comparison?.price > 0) || row.valuationDate !== book.formationSession ||
          row.comparison.date !== row.valuationDate || !Number.isFinite(filedAt) || filedAt >= Date.parse(book.cutoffUtc) ||
          !estimate ||
          !close(row.fairValue, estimate.fairValue) || !close(row.fiveYearTarget, estimate.fiveYearTarget) ||
          !close(row.entryCeiling, estimate.entryCeiling) || !close(row.hurdleRate, estimate.hurdleRate) ||
          !close(row.bank.presentValueOfDistributions, estimate.presentValueOfDistributions) ||
          !close(row.bank.presentValueOfTerminalPrice, estimate.presentValueOfTerminalPrice) ||
          !close(row.comparison.discount, 1 - row.comparison.price / row.fairValue) ||
          !close(row.comparison.upside, row.fairValue / row.comparison.price - 1)) {
        throw new Error("Invalid bank valuation output.");
      }
    } else if (row.status !== "unavailable" || typeof row.reason !== "string" || !row.reason) {
      throw new Error("Missing bank valuation explanation.");
    }
  }
  if (snapshot.reit !== undefined) {
    if (snapshot.reit.schemaVersion !== 1 || !Array.isArray(snapshot.reit.valuations) || !Array.isArray(snapshot.reit.unavailable)) {
      throw new Error("Invalid REIT valuation snapshot.");
    }
    const reitIds = new Set<string>();
    for (const row of [...snapshot.reit.valuations, ...snapshot.reit.unavailable]) {
      const id = `${row.ticker}/${row.issuerId}`;
      if (!/^[A-Z0-9.-]+$/.test(row.ticker) || !row.issuerId || !/^\d{10}$/.test(row.issuerId) || reitIds.has(id)) {
        throw new Error("Invalid REIT valuation identity.");
      }
      reitIds.add(id);
      if (row.status === "valued") {
        const estimate = row.reit ? valueReit({
          ffoPerShare: row.reit.ffoPerShare,
          ffoGrowthRate: row.reit.ffoGrowthRate,
          dividendPayoutRatio: row.reit.dividendPayoutRatio,
          hurdleRate: row.reit.hurdleRate,
          currentPricePerShare: row.comparison.price,
        }) : null;
        if (!estimate || !close(row.fairValue, estimate.fairValue) || !close(row.fiveYearTarget, estimate.fiveYearTarget)) {
          throw new Error("Invalid REIT valuation output.");
        }
      } else if (typeof row.reason !== "string" || !row.reason) {
        throw new Error("Missing REIT valuation explanation.");
      }
    }
  }
  return snapshot;
}

/** All surfaces use the same atomic hosted snapshot, with bundled recovery data. */
export async function getRefreshedValuationPublication(options?: {
  forSocialImage?: boolean;
  omitValuationTag?: boolean;
  forceCheck?: boolean;
}, readStamp = publicationStamp): Promise<ValuationPublication | null> {
  const decoupleTag = options?.forSocialImage === true || options?.omitValuationTag === true;
  const stamp = process.env.NODE_ENV === "production" && !decoupleTag ? await readStamp() : null;
  // Keep static pages and dynamic API responses on the same bundled test publication.
  if (process.env.NODE_ENV !== "production" || process.env.AMBER_OFFLINE_BROWSER_BUILD === "1") return null;
  const purged = stamp !== null && stamp !== verifiedStamp;
  if (!options?.forceCheck && !purged && Date.now() < nextAttempt) return lastVerified ?? null;
  // A read that began before the purge can still return the earlier publication.
  if (pending && purged && pendingStamp !== stamp) await pending;
  if (pending) return pending;
  pendingStamp = stamp;
  pending = (async () => {
    const read = async (url: string) => {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(8000),
        // Social images and filing/SBC wedge pages stay decoupled from daily
        // valuation-snapshot tag purges so crawlers do not regenerate them nightly.
        next: decoupleTag
          ? { revalidate: 604800 }
          : { revalidate: 604800, tags: ["valuation-snapshot"] },
      });
      if (!response.ok) throw new Error(`Valuation snapshot request failed (${response.status}).`);
      const etag = response.headers.get("etag");
      if (etag && lastVerified?.etag === etag) {
        void response.body?.cancel();
        return lastVerified;
      }
      const body = await response.text();
      if (body.length > 1_500_000) throw new Error("Valuation snapshot exceeds its size limit.");
      const digest = createHash("sha256").update(body).digest("hex");
      if (lastVerified?.digest === digest) return etag && lastVerified.etag !== etag ? { ...lastVerified, etag } : lastVerified;
      return { digest, etag, snapshot: validateValuationSnapshot(JSON.parse(body)) };
    };
    try {
      lastVerified = await read(snapshotUrl);
      nextAttempt = Date.now() + SNAPSHOT_MEMORY_TTL_MS;
    } catch (error) {
      console.error("Unable to refresh the valuation snapshot", error);
      if (!lastVerified) {
        try {
          lastVerified = await read(snapshotUrl.replace("latest.json", "previous.json"));
        } catch (previousError) {
          console.error("Unable to read the previous valuation snapshot", previousError);
        }
      }
      nextAttempt = Date.now() + SNAPSHOT_FAILURE_BACKOFF_MS;
    }
    if (stamp !== null) verifiedStamp = stamp;
    return lastVerified ?? null;
  })();
  try {
    return await pending;
  } finally {
    pending = undefined;
  }
}

export async function getRefreshedValuationSnapshot(options?: {
  forSocialImage?: boolean;
  omitValuationTag?: boolean;
  forceCheck?: boolean;
}): Promise<ValuationSnapshot | null> {
  return (await getRefreshedValuationPublication(options))?.snapshot ?? null;
}
