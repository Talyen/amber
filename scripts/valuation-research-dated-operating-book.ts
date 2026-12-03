import { readFileSync } from "node:fs";
import { loadDatedOperatingBook as loadBook } from "../src/lib/operating-valuation/dated-operating-book.ts";

export type { DatedOperatingCompany } from "../src/lib/operating-valuation/dated-operating-book.ts";

const research = new URL("../research/valuation/", import.meta.url);

export function loadDatedOperatingBook(inputFile: string, snapshotFile: string) {
  return loadBook(inputFile, snapshotFile, name => readFileSync(new URL(name, research)));
}
