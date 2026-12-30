import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import type { SensitivityEffect } from "./sensitivities.ts";
import type PublishedBook from "../../data/generated/operating-valuation.json";
import type UniverseBook from "../../data/generated/operating-valuation-universe.json";
import { loadOperatingValuationPreview } from "./operating-preview.ts";
import type { ValuationSnapshot } from "../valuation-snapshot.ts";

let cachedUniverseBook: typeof UniverseBook | undefined;
function getBundledUniverseBook(): typeof UniverseBook {
  cachedUniverseBook ??= JSON.parse(
    readFileSync(join(process.cwd(), "src/data/generated/operating-valuation-universe.json"), "utf8"),
  ) as typeof UniverseBook;
  return cachedUniverseBook;
}

/** Year-over-year span that contains a business acquisition worth at least 20% of prior total assets. */
export type MaterialAcquisition = { from: string; through: string; proFormaGrowth?: number };
type Preview = ReturnType<typeof loadOperatingValuationPreview>;
type Dated = Pick<Preview, "formationSession" | "cutoffUtc" | "benchmarkRate" | "minimumDiscount">;
export type OperatingCompanyShadow = Dated & (Preview["valued"][number] | Preview["withheld"][number]) & {
  filingAccession?: string;
  sensitivityEffects?: SensitivityEffect[];
  modelVersion?: string;
  scenarioOperatingEarningsPerShare?: number | null;
  withinResearchUniverse?: boolean;
  healthStatus?: string;
  materialAcquisition?: MaterialAcquisition;
};
type Lookup = (ticker: string, cik: string | number | null | undefined) => OperatingCompanyShadow | undefined;

let cached: { key: string; lookup: Lookup } | undefined;
const publishedDigest = "33c97fd104a30a95c3be29d0368b2c1cfbb7acb965e8d2b220dbcfae1f1ddcc6";

export function isOperatingShadowEnabled() {
  return process.env.NODE_ENV === "development" && Boolean(process.env.AMBER_OPERATING_PREVIEW_DIR);
}

function lookupForBook(book: Pick<Preview, "formationSession" | "cutoffUtc" | "benchmarkRate" | "minimumDiscount" | "valued" | "withheld">): Lookup {
  const { formationSession, cutoffUtc, benchmarkRate, minimumDiscount } = book;
  const companies = new Map<string, OperatingCompanyShadow>();
  for (const row of [...book.valued, ...book.withheld]) {
    const id = row.ticker.toUpperCase() + "/" + row.issuerId;
    if (companies.has(id)) throw new Error(`Duplicate operating valuation identity: ${id}`);
    companies.set(id, { ...row, formationSession, cutoffUtc, benchmarkRate, minimumDiscount });
  }
  return (ticker, cik) => {
    const digits = String(cik ?? "").trim();
    if (!/^\d{1,10}$/.test(digits)) return undefined;
    return companies.get(ticker.toUpperCase().trim() + "/" + digits.padStart(10, "0"));
  };
}

export function validatePublishedOperatingBook(book: typeof PublishedBook) {
  assert.equal(book.schemaVersion, 1);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(book.formationSession));
  assert.ok(book.cutoffUtc.startsWith(book.formationSession) && Number.isFinite(Date.parse(book.cutoffUtc)));
  assert.ok([book.inputSha256, book.snapshotSha256].every(value => /^[a-f0-9]{64}$/.test(value)));
  assert.ok(book.benchmarkRate > -1 && book.minimumDiscount > 0 && book.minimumDiscount < 1);
  const identities = new Set<string>();
  for (const company of book.valued) {
    assert.ok(company.status === "valued" && /^[A-Z0-9.-]+$/.test(company.ticker) && /^\d{10}$/.test(company.issuerId));
    const identity = company.ticker + "/" + company.issuerId;
    assert.ok(!identities.has(identity), `Duplicate operating valuation identity: ${identity}`);
    identities.add(identity);
    assert.ok(company.formationPriceUsdPerShare > 0 && company.capitalizationUsd > 0);
    assert.ok(Number.isFinite(Date.parse(company.filingAcceptedAt)) && Date.parse(company.filingAcceptedAt) <= Date.parse(book.cutoffUtc));
    assert.deepEqual(company.targets.map(target => target.years), [3, 5, 7]);
    for (const target of company.targets) {
      const current = target.futureUsdPerShare / (1 + book.benchmarkRate) ** target.years;
      const close = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1, Math.abs(b)) * 1e-12;
      assert.ok(target.futureUsdPerShare > 0 && close(target.currentEquivalentUsdPerShare, current)
        && close(target.entryCeilingUsdPerShare, current * (1 - book.minimumDiscount))
        && close(target.discountAtSnapshot, 1 - company.formationPriceUsdPerShare / current));
    }
  }
}

function publishedLookup(): Lookup {
  // Verify the published bytes before a JSON loader can reserialize numeric values.
  const json = readFileSync(join(process.cwd(), "src/data/generated/operating-valuation.json"), "utf8").trimEnd();
  assert.equal(createHash("sha256").update(json).digest("hex"), publishedDigest,
    "The published operating valuation snapshot does not match its verified digest.");
  const publishedBook = JSON.parse(json) as typeof PublishedBook;
  validatePublishedOperatingBook(publishedBook);
  const book = { ...publishedBook, withheld: [] } as unknown as Pick<Preview,
    "formationSession" | "cutoffUtc" | "benchmarkRate" | "minimumDiscount" | "valued" | "withheld">;
  return lookupForBook(book);
}

/** Resolve a complete refreshed book, retaining earlier verified values for gaps. */
export function getRefreshedOperatingCompanyShadowLookup(snapshot?: ValuationSnapshot | null): Lookup {
  if (isOperatingShadowEnabled()) return getOperatingCompanyShadowLookup();
  const book = snapshot?.operating ?? getBundledUniverseBook();
  const current = lookupForBook(book as unknown as Parameters<typeof lookupForBook>[0]);
  let previous: Lookup | undefined;
  return (ticker, issuer) => {
    const result = current(ticker, issuer);
    if (result?.status === "valued") return result;
    previous ??= getOperatingCompanyShadowLookup();
    return previous(ticker, issuer) ?? result;
  };
}

export function getOperatingCompanyShadowLookup(): Lookup {
  if (!isOperatingShadowEnabled()) {
    if (cached?.key === publishedDigest) return cached.lookup;
    const lookup = publishedLookup();
    cached = { key: publishedDigest, lookup };
    return lookup;
  }
  const directory = process.env.AMBER_OPERATING_PREVIEW_DIR!;
  const pin = process.env.AMBER_OPERATING_PREVIEW_QUALIFICATION_SHA256;
  const files = ["formation-inputs.json", "forecasts.json"];
  if (pin !== undefined) files.push("qualification.json");
  // A refresh replaces the dated files. Retain only the current verified book.
  const versions = files.map(file => {
    const { ino, size, ctimeNs } = statSync(join(directory, file), { bigint: true });
    return [ino, size, ctimeNs].join("/");
  });
  const definitions = join(process.cwd(), "research", "valuation");
  const key = JSON.stringify([directory, definitions, pin, versions]);
  if (cached?.key === key) return cached.lookup;

  const book = loadOperatingValuationPreview(directory, definitions, pin);
  const lookup = lookupForBook(book);
  cached = { key, lookup };
  return lookup;
}

export function getOperatingCompanyShadow(ticker: string, cik: string | number | null | undefined) {
  return getOperatingCompanyShadowLookup()?.(ticker, cik);
}
