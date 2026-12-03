import fs from "node:fs";
import path from "node:path";
import { sanitizeGeneratedCompany } from "../src/data/generated-company-sanitize.ts";
import type { CompanySnapshot } from "../src/lib/finance.ts";

function writeRows(filename: string, rows: object[]) {
  // Keep generated diffs readable at the company level.
  fs.writeFileSync(filename, `[\n${rows.map((row) => JSON.stringify(row)).join(",\n")}\n]\n`);
}

export function writeCompanyData(outDir: string, snapshots: CompanySnapshot[]) {
  writeRows(path.join(outDir, "companies.json"), snapshots.map(sanitizeGeneratedCompany));
}
