import { sha256 } from "./valuation-research-engine-archive.ts";
import { isDate } from "./valuation-research-time.ts";

const archives = "https://www.sec.gov/Archives";
const forms = new Set(["25", "25/A", "25-NSE", "25-NSE/A"]);
const masterHeader = "CIK|Company Name|Form Type|Date Filed|File Name";

export function readDelistingNotices(indexDate: string, bytes: Buffer) {
  const lines = bytes.toString("latin1").trimEnd().split(/\r?\n/);
  const header = lines.findIndex((line) => line.trim() === masterHeader);
  const received = lines.find((line) => line.startsWith("Last Data Received:"))?.split(":")[1]?.trim();
  const receivedDate = received ? Date.parse(`${received} UTC`) : NaN;
  if (!isDate(indexDate) || header < 0 || !/^[-]+$/.test(lines[header + 1]?.trim() ?? "") ||
      receivedDate !== Date.parse(indexDate)) throw new Error(`Invalid SEC master index for ${indexDate}.`);
  const notices = new Map<string, { issuerId: string; issuerName: string; filedDate: string; form: string; filingUrl: string }>();
  for (const row of lines.slice(header + 2)) {
    if (!row.trim()) continue;
    const fields = row.trim().split("|");
    if (fields.length !== 5) throw new Error(`Invalid SEC master index row for ${indexDate}.`);
    const [cik, issuerName, form, filed, path] = fields;
    if (!forms.has(form)) continue;
    const filedDate = filed.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
    if (!/^\d{1,10}$/.test(cik) || !issuerName.trim() || !isDate(filedDate) || filedDate > indexDate ||
        !new RegExp(`^edgar/data/${cik}/[0-9]{10}-[0-9]{2}-[0-9]{6}\\.txt$`).test(path)) {
      throw new Error(`Invalid Form 25 index row for ${indexDate}.`);
    }
    notices.set(row.trim(), { issuerId: cik.padStart(10, "0"), issuerName, filedDate, form, filingUrl: `${archives}/${path}` });
  }
  return { schemaVersion: 1, indexDate, sourceSha256: sha256(bytes), notices: [...notices.values()] };
}

