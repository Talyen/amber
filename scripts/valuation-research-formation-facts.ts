import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { fileHash } from "./valuation-research-pilot.ts";
import { readSecSubmissions, scopeCompanyFactsToFormation, secQuarterArchives } from "./valuation-research-sec.ts";
import { createResearchEdgarDownload } from "./valuation-research-sec-checkpoints.ts";
import { classifyDatedValuationBusiness } from "../src/lib/valuation-business.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

const [auditPath, archiveDirectory, output, ...options] = process.argv.slice(2);
const publicEdgar = options.includes("--public-edgar");
const rawDirectories = options.filter((item) => item !== "--public-edgar");
if (!auditPath || !archiveDirectory || !output || (!publicEdgar && !rawDirectories.length)) {
  throw new Error("Usage: valuation-research-formation-facts.ts AUDIT_JSON SEC_ARCHIVES OUTPUT_DIRECTORY [--public-edgar] [RAW_COMPANY_FACTS...]");
}
const auditBytes = readFileSync(auditPath);
const audit = JSON.parse(auditBytes.toString("utf8")) as {
  formation: ExchangeSession;
  secArchiveQuarterCount?: number;
  sourceSha256: Record<string, string>;
  rows: { disposition: string; filing?: { cik: string; accession?: string } | null }[];
};
const issuers = new Set(audit.rows.flatMap(({ disposition, filing }) =>
  disposition === "quote-and-dated-filing-candidate" && filing ? [filing.cik] : []));
if (!issuers.size || [...issuers].some((issuer) => !/^\d{10}$/.test(issuer))) throw new Error("Invalid audit issuer population.");
const archives = secQuarterArchives(archiveDirectory, audit.formation.date, audit.secArchiveQuarterCount ?? 12);
const archiveHashes = Object.fromEntries(await Promise.all(archives.map(async (path) => [basename(path), await fileHash(path)])));
for (const [file, hash] of Object.entries(archiveHashes)) {
  if (audit.sourceSha256[file] && audit.sourceSha256[file] !== hash) throw new Error(`SEC audit archive changed: ${file}.`);
}
const filings = await readSecSubmissions(archives, audit.formation, publicEdgar);
const accessions = Map.groupBy(filings.values(), ({ cik }) => cik);
mkdirSync(output);
const missing: string[] = [];
const publicSources = new Map<string, string>();
const sources: Record<string, { originalSha256: string; filteredSha256: string }> = {};
const remoteEligible = new Set(audit.rows.flatMap(({ filing, disposition }) => {
  const header = filing?.accession ? filings.get(filing.accession) : null;
  return disposition === "quote-and-dated-filing-candidate" && header?.incorporationCountry === "US" && /^10-[KQ]/.test(header.form) &&
    classifyDatedValuationBusiness({ sector: "", sic: header.sic }).route === "operating" ? [header.cik] : [];
}));
const download = createResearchEdgarDownload(process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com");
const population = [...issuers];
async function stage(issuer: string) {
  const name = `CIK${issuer}.json.gz`;
  const path = rawDirectories.map((directory) => join(directory, name)).find(existsSync);
  let original = path ? readFileSync(path) : null;
  if (!original && publicEdgar && remoteEligible.has(issuer)) {
    const publicFile = `/api/xbrl/companyfacts/CIK${issuer}.json`;
    try {
      const bytes = await download(publicFile);
      original = gzipSync(bytes);
      publicSources.set(name, sha256(bytes));
    } catch (error) {
      if (!(error instanceof Error && /^SEC HTTP 404\b/.test(error.message))) throw error;
    }
  }
  if (!original) {
    missing.push(issuer);
    return;
  }
  const known = new Set((accessions.get(issuer) ?? []).map(({ accession }) => accession));
  const filtered = scopeCompanyFactsToFormation(original, issuer, known, audit.formation.date);
  writeFileSync(join(output, name), filtered, { flag: "wx" });
  sources[name] = { originalSha256: sha256(original), filteredSha256: sha256(filtered) };
}
if (publicEdgar) {
  await Promise.all(Array.from({ length: 6 }, async (_, offset) => {
    for (let index = offset; index < population.length; index += 6) await stage(population[index]);
  }));
} else {
  for (const issuer of population) await stage(issuer);
}
const receipt = { schemaVersion: 1, formation: audit.formation, auditSha256: sha256(auditBytes), archiveHashes,
  sources: Object.fromEntries(population.flatMap((issuer) => {
    const name = `CIK${issuer}.json.gz`;
    return sources[name] ? [[name, sources[name]]] : [];
  })), missing: population.filter((issuer) => missing.includes(issuer)),
  ...(publicEdgar ? { publicSources: Object.fromEntries([...publicSources].sort(([a], [b]) => a.localeCompare(b))) } : {}) };
writeFileSync(join(output, "formation-facts-receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ registeredIssuers: issuers.size, scopedFiles: Object.keys(sources).length,
  ...(publicEdgar ? { publicReads: publicSources.size, missingCount: missing.length } : { missing }) }));
