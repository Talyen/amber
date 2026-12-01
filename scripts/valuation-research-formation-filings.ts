import { sha256 } from "./valuation-research-engine-archive.ts";
import type { ProductInputs, SourceCompany } from "./valuation-research-live-source.ts";
import type { Edgardownload } from "./valuation-research-sec-checkpoints.ts";
import { filingAvailableAt, isDate, type ExchangeSession } from "./valuation-research-time.ts";

export type FormationFilingCatalogs = Record<string, { observedAt: string; sha256: string; payloadBase64: string }>;

const catalogPath = (cik: string) => `/submissions/CIK${cik}.json`;
const accessionPattern = /^\d{10}-\d{2}-\d{6}$/;

export async function captureFormationFilingCatalogs(inputs: ProductInputs, session: ExchangeSession, download: Edgardownload) {
  const issuers = new Set(inputs.companies.flatMap(({ cik, lastFiling }) =>
    lastFiling.date === session.date && accessionPattern.test(lastFiling.accessionNumber) &&
    /^\d{1,10}$/.test(cik) && Number(cik) > 0 ? [cik.padStart(10, "0")] : []));
  const catalogs = await Promise.all([...issuers].sort().map(async (cik) => {
    try {
      const bytes = await download(catalogPath(cik));
      const observedAt = new Date(Date.now()).toISOString();
      return [cik, { observedAt, sha256: sha256(bytes), payloadBase64: bytes.toString("base64") }] as const;
    } catch {
      // Unavailable on the source clock. Only forecasts that need this catalog are withheld.
      return null;
    }
  }));
  return Object.fromEntries(catalogs.filter((catalog) => catalog !== null)) satisfies FormationFilingCatalogs;
}

export function formationFilingEvidence(
  filing: SourceCompany["lastFiling"], cik: string, inputs: ProductInputs, session: ExchangeSession,
) {
  const catalog = inputs.formationFilingCatalogs?.[cik];
  if (!catalog || filing.date !== session.date || !accessionPattern.test(filing.accessionNumber) ||
      isDate(catalog.observedAt) || Date.parse(catalog.observedAt) < Date.parse(inputs.observedAt) ||
      !filingAvailableAt({ accession: filing.accessionNumber, publishedAt: catalog.observedAt }, session)) return null;
  const bytes = Buffer.from(catalog.payloadBase64, "base64");
  if (sha256(bytes) !== catalog.sha256) throw new Error("Formation EDGAR catalog digest does not match.");
  try {
    const record = JSON.parse(bytes.toString("utf8")) as {
      cik: number | string;
      filings?: { recent?: {
        accessionNumber?: string[]; form?: string[]; reportDate?: string[];
        filingDate?: string[]; acceptanceDateTime?: string[];
      } };
    };
    if (String(record.cik).padStart(10, "0") !== cik) return null;
    const recent = record.filings?.recent;
    const accessions = recent?.accessionNumber;
    if (!Array.isArray(accessions)) return null;
    const index = accessions.indexOf(filing.accessionNumber);
    if (index < 0 || index !== accessions.lastIndexOf(filing.accessionNumber) ||
        recent?.reportDate?.[index] !== filing.periodEnd || recent?.filingDate?.[index] !== filing.date ||
        recent?.form?.[index]?.replace(/\/A$/, "") !== filing.type) return null;
    const acceptedAt = recent?.acceptanceDateTime?.[index];
    // The public catalog must have been visible before the auction, and
    // EDGAR must have accepted the accession by the database snapshot.
    if (!acceptedAt || isDate(acceptedAt) ||
        !filingAvailableAt({ accession: filing.accessionNumber, acceptedAt }, session) ||
        Date.parse(acceptedAt) > Date.parse(inputs.observedAt)) return null;
    return { acceptedAt, observedAt: catalog.observedAt, catalogSha256: catalog.sha256,
      source: `https://data.sec.gov${catalogPath(cik)}` };
  } catch {
    return null;
  }
}
