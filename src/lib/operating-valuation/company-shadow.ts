import { statSync } from "node:fs";
import { join } from "node:path";
import { loadOperatingValuationPreview } from "./operating-preview.ts";

type Preview = ReturnType<typeof loadOperatingValuationPreview>;
type Dated = Pick<Preview, "formationSession" | "cutoffUtc" | "benchmarkRate" | "minimumDiscount">;
export type OperatingCompanyShadow = Dated & (Preview["valued"][number] | Preview["withheld"][number]);
type Lookup = (ticker: string, cik: string | number | null | undefined) => OperatingCompanyShadow | undefined;

let cached: { key: string; lookup: Lookup } | undefined;

export function isOperatingShadowEnabled() {
  return process.env.NODE_ENV === "development" && Boolean(process.env.AMBER_OPERATING_PREVIEW_DIR);
}

export function getOperatingCompanyShadowLookup(): Lookup | undefined {
  if (!isOperatingShadowEnabled()) return;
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
  const { formationSession, cutoffUtc, benchmarkRate, minimumDiscount } = book;
  const companies = new Map<string, OperatingCompanyShadow>();
  for (const row of [...book.valued, ...book.withheld]) {
    const id = row.ticker.toUpperCase() + "/" + row.issuerId;
    if (companies.has(id)) throw new Error(`Duplicate operating valuation identity: ${id}`);
    companies.set(id, { ...row, formationSession, cutoffUtc, benchmarkRate, minimumDiscount });
  }
  const lookup: Lookup = (ticker, cik) => {
    const digits = String(cik ?? "").trim();
    if (!/^\d{1,10}$/.test(digits)) return undefined;
    return companies.get(ticker.toUpperCase().trim() + "/" + digits.padStart(10, "0"));
  };
  cached = { key, lookup };
  return lookup;
}

export function getOperatingCompanyShadow(ticker: string, cik: string | number | null | undefined) {
  return getOperatingCompanyShadowLookup()?.(ticker, cik);
}
