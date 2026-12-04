import fs from "node:fs";
import path from "node:path";
import type { CompanySnapshot } from "../src/lib/finance.ts";

export function writeCompanyData(outDir: string, snapshots: CompanySnapshot[]) {
  // Omit legacy missing fields as each company is serialized.
  const rows = snapshots.map((company) =>
    JSON.stringify(company, (_key, value) => value === "$undefined" ? undefined : value));
  fs.writeFileSync(path.join(outDir, "companies.json"), `[\n${rows.join(",\n")}\n]\n`);
}
