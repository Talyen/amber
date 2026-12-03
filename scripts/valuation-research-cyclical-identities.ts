import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { filingIdentity, issuerNameKey } from "./valuation-research-pilot.ts";
import { readSecSubmissions, secQuarterArchives } from "./valuation-research-sec.ts";

type ObjectRef = { sha256: string; bytes: number };
type Position = { sourceRow: number; name: string; disposition: string; filedIndustry?: string; cusip?: string; isin?: string };
type Roster = { decisionAt: string; holdings: Position[] };

const clockPath = "research/valuation/reinvestment-input-registration.json";
const registrationPath = "research/valuation/cyclical-input-registration.json";
const root = ".valuation-backtest";
const objects = join(root, "snapshots/objects");
const parse = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;
const digests = new Map<string, string>();

async function archiveDigest(file: string) {
  const info = statSync(file);
  const key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
  const cached = digests.get(key);
  if (cached) return cached;
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  const digest = hash.digest("hex");
  digests.set(key, digest);
  return digest;
}

function preserve(bytes: Buffer) {
  const digest = sha256(bytes);
  const file = join(objects, digest);
  try {
    writeFileSync(file, bytes, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    assert.equal(sha256(readFileSync(file)), digest);
  }
  return { sha256: digest, bytes: bytes.length };
}

async function formationReceipt({ decisionAt, holdings }: Roster, directory: string) {
  const session = { date: decisionAt.slice(0, 10), closeAt: decisionAt };
  const sources = secQuarterArchives(join(root, directory, "inputs/sec"), session.date, 5);
  const archives: Record<string, string> = {};
  for (const file of sources) archives[basename(file)] = await archiveDigest(file);
  const filings = await readSecSubmissions(sources, session);
  const byName = filingIdentity([...filings.values()], session);
  const detail = holdings.map((position) => {
    const { name, disposition } = position;
    if (disposition !== "candidate-equity") return { ...position, identityStatus: "non-equity", candidates: [] };
    const candidates = [...(byName.get(issuerNameKey(name))?.values() ?? [])].map(
      ({ cik, name, sic, accession, periodEnd, acceptedAt, filed, archive }) =>
        ({ cik, name, sic, accession, periodEnd, acceptedAt, filed, archive: basename(archive) }),
    ).sort((a, b) => a.cik.localeCompare(b.cik));
    const identityStatus = candidates.length === 1 ? "unique-filed-name" : candidates.length ? "ambiguous-filed-name" : "no-filed-name-match";
    return { ...position, identityStatus, candidates };
  });
  const linked = detail.filter(({ identityStatus }) => identityStatus === "unique-filed-name");
  const sicCounts = Object.fromEntries([...Map.groupBy(linked, ({ candidates }) => candidates[0].sic)]
    .map(([sic, rows]) => [sic, new Set(rows.map(({ candidates }) => candidates[0].cik)).size]));
  return {
    detail,
    summary: { decisionAt, archives, equityRows: holdings.filter(({ disposition }) => disposition === "candidate-equity").length,
      matchStatusCounts: Object.fromEntries([...Map.groupBy(detail, ({ identityStatus }) => identityStatus)]
        .map(([status, rows]) => [status, rows.length])),
      linkedDistinctCiks: new Set(linked.map(({ candidates }) => candidates[0].cik)).size,
      distinctCiksByContemporaneousSic: sicCounts },
  };
}

async function recover(input: string) {
  const receiptBytes = readFileSync(input);
  const receipt = parse<{ registrationSha256: string; holdingsDetail: ObjectRef }>(receiptBytes);
  const registrationBytes = readFileSync(registrationPath);
  assert.equal(sha256(registrationBytes), receipt.registrationSha256);
  const registration = parse<{ formationClockRegistrationSha256: string }>(registrationBytes);
  const clockBytes = readFileSync(clockPath);
  assert.equal(sha256(clockBytes), registration.formationClockRegistrationSha256);
  const { formations } = parse<{ formations: { decisionAt: string; directory: string }[] }>(clockBytes);
  const ref = receipt.holdingsDetail;
  assert.match(ref.sha256, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(objects, ref.sha256));
  assert.equal(bytes.length, ref.bytes);
  assert.equal(sha256(bytes), ref.sha256);
  const rosters = parse<Roster[]>(gunzipSync(bytes));
  assert.deepEqual(rosters.map(({ decisionAt }) => decisionAt), formations.map(({ decisionAt }) => decisionAt));
  const results = [];
  for (const [index, roster] of rosters.entries()) results.push(await formationReceipt(roster, formations[index].directory));
  const code = [import.meta.url, new URL("./valuation-research-sec.ts", import.meta.url),
    new URL("./valuation-research-pilot.ts", import.meta.url), new URL("./valuation-research-time.ts", import.meta.url),
    new URL("./valuation-research-engine-archive.ts", import.meta.url)];
  return { schemaVersion: 1, mode: "cyclical-filed-name-and-sic-screen", inputReceiptSha256: sha256(receiptBytes),
    criterion: "Exact normalized filed name with a unique issuer in the available SEC header inventory. SIC is a research lead and requires an operating-scope and security-class reconciliation.",
    sourceCodeSha256: Object.fromEntries(code.map((url) => [basename(fileURLToPath(url)), sha256(readFileSync(fileURLToPath(url)))])),
    formations: results.map(({ summary }) => summary),
    detail: preserve(gzipSync(JSON.stringify(results.map(({ summary, detail }) => ({ decisionAt: summary.decisionAt, positions: detail }))) + "\n")) };
}

const [input, output] = process.argv.slice(2);
if (!input || !output || process.argv.length !== 4) {
  throw new Error("Use valuation-research-cyclical-identities.ts INPUT_RECEIPT NEW_RECEIPT.");
}
writeFileSync(output, JSON.stringify(await recover(input), null, 2) + "\n", { flag: "wx" });
