import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth } from "./valuation-research-portfolio.ts";
import { filedProfitability, midrank } from "./valuation-research-profitability.ts";
import { publicProfitabilityAnnual, publicProfitabilityEligible, type ProfitabilityForecast } from "./valuation-research-public-profitability.ts";
import { createResearchEdgarDownload } from "./valuation-research-sec-checkpoints.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

type CatalogRow = { cik: string; catalog: { sha256: string } | null };
type Pin = { endpoint: string; sha256: string; observedAt: string };
type CompanyFacts = { cik: number; facts: { "us-gaap"?: Parameters<typeof filedProfitability>[0] } };
const research = "research/valuation";
const registration = "prospective-public-profitability-screen-registration.json";
const historicalRegistration = "operating-profitability-pooled-registration.json";
const decode = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8"));

if (import.meta.main) {
  const [mode, sources, preview, archive] = process.argv.slice(2);
  assert.ok((mode === "collect" || mode === "replay") && sources && preview && archive,
    "Supply collect or replay, the public formation source directory, checked forecast preview directory, and private Company Facts archive.");
  const policyBytes = readFileSync(join(research, registration));
  const policy = decode<{ decision: string; registeredAt: string; historicalPolicySha256: string; minimumDistinctIssuers: number }>(policyBytes);
  assert.equal(policy.historicalPolicySha256, sha256(readFileSync(join(research, historicalRegistration))));
  const previewBytes = readFileSync(join(preview, "decision-forecast-ledger.json"));
  const proof = decode<{ decision: ExchangeSession; mode: string; forecastLedgerSha256: string; receiptSha256: Record<string, string> }>(
    readFileSync(join(preview, "decision-forecast-intake.json")));
  assert.equal(proof.mode, "official-crosschecked");
  assert.equal(proof.decision.date, policy.decision);
  assert.equal(sha256(previewBytes), proof.forecastLedgerSha256);
  const financial = readFileSync(join(sources, "financial-report.json"));
  const catalogReport = readFileSync(join(sources, "catalog-intake.json"));
  const catalogLedger = readFileSync(join(sources, "cat-ledger.json"));
  assert.equal(sha256(financial), proof.receiptSha256["financial-report.json"]);
  assert.equal(sha256(catalogReport), decode<{ catalogReceiptSha256: string }>(financial).catalogReceiptSha256);
  assert.equal(sha256(catalogLedger), decode<{ outputLedgerSha256: string }>(catalogReport).outputLedgerSha256);
  const catalogs = new Map(decode<CatalogRow[]>(catalogLedger).map(({ cik, catalog }) => [cik, catalog?.sha256]));
  const { rows } = decode<{ rows: ProfitabilityForecast[] }>(previewBytes);
  const eligible = publicProfitabilityEligible(rows);
  if (mode === "collect") mkdirSync(archive, { recursive: true, mode: 0o700 });
  const download = createResearchEdgarDownload(process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com");
  const pending = [...new Set(eligible.map(({ issuerId }) => issuerId))].sort();
  const sourcesByIssuer = new Map<string, {
    status: string; companyFacts?: Pin; annualAccession?: string; catalogSha256?: string; candidate?: number; proxy?: number;
  }>();
  let next = 0;
  let stopped = false;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < pending.length && !stopped) {
      const issuer = pending[next++];
      const catalogSha256 = catalogs.get(issuer);
      if (!catalogSha256) {
        sourcesByIssuer.set(issuer, { status: "missing-catalog" });
        continue;
      }
      const basename = `CIK${issuer}.json`;
      const catalogBytes = gunzipSync(readFileSync(join(sources, "issuer-catalogs", basename + ".gz")));
      assert.equal(sha256(catalogBytes), catalogSha256);
      const filing = publicProfitabilityAnnual(catalogBytes, issuer, proof.decision);
      if (!filing) {
        sourcesByIssuer.set(issuer, { status: "no-eligible-original-annual" });
        continue;
      }
      const endpoint = "/api/xbrl/companyfacts/" + basename;
      const sourceFile = join(archive, basename + ".gz");
      const pinFile = join(archive, basename + ".pin");
      let bytes: Buffer;
      let pin: Pin;
      if (existsSync(pinFile)) {
        pin = decode<Pin>(readFileSync(pinFile));
        bytes = gunzipSync(readFileSync(sourceFile));
        assert.equal(pin.endpoint, endpoint);
        assert.equal(pin.sha256, sha256(bytes));
        assert.ok(Date.parse(pin.observedAt) >= Date.parse(policy.registeredAt));
      } else if (mode === "collect") {
        try {
          bytes = await download(endpoint);
        } catch (error) {
          stopped ||= /EDGAR (throttled|denied access)|SEC HTTP (403|429)\b/.test(String(error));
          sourcesByIssuer.set(issuer, { status: "missing-company-facts" });
          continue;
        }
        pin = { endpoint, sha256: sha256(bytes), observedAt: new Date().toISOString() };
        writeFileSync(sourceFile, gzipSync(bytes), { mode: 0o600 });
        writeFileSync(pinFile, JSON.stringify(pin) + "\n", { flag: "wx", mode: 0o600 });
      } else {
        sourcesByIssuer.set(issuer, { status: "missing-company-facts" });
        continue;
      }
      const facts = decode<CompanyFacts>(bytes);
      assert.equal(String(facts.cik).padStart(10, "0"), issuer);
      const { cashStatementCandidate, operatingCashProxy } = filedProfitability(facts.facts["us-gaap"] ?? {}, filing.accession, filing.periodEnd);
      const paired = cashStatementCandidate !== null && operatingCashProxy !== null;
      sourcesByIssuer.set(issuer, { status: paired ? "paired" : "incomplete-filed-profitability",
        companyFacts: pin, annualAccession: filing.accession, catalogSha256,
        ...(paired ? { candidate: cashStatementCandidate, proxy: operatingCashProxy } : {}) });
    }
  }));
  assert.ok(!stopped, "EDGAR paused the batch. Retry later using the original source pins.");

  function coverage(group: typeof eligible) {
    const paired = group.flatMap((row) => {
      const basis = sourcesByIssuer.get(row.issuerId);
      return basis?.status === "paired" ? [{ ...row, candidate: basis.candidate!, proxy: basis.proxy! }] : [];
    });
    const distinct = (items: typeof eligible) => new Set(items.map(({ issuerId }) => issuerId)).size;
    const gap = midrank(paired, (row) => row.gap);
    const orders = (key: "candidate" | "proxy") => {
      const ranks = midrank(paired, (row) => row[key]);
      return selectTopFifth(paired.map(({ securityId, issuerId }) =>
        ({ securityId, issuerId, score: (gap.get(securityId)! + ranks.get(securityId)!) / 2 }))).intended;
    };
    const candidate = orders("candidate"), proxy = orders("proxy");
    const proxyIds = new Set(proxy.map(({ securityId }) => securityId));
    return { eligibleSecurities: group.length, eligibleIssuers: distinct(group), pairedSecurities: paired.length,
      pairedIssuers: distinct(paired), meetsIssuerFloor: distinct(paired) >= policy.minimumDistinctIssuers,
      selectedSecurities: candidate.length, candidateSelectionsOutsideProxy: candidate.filter(({ securityId }) => !proxyIds.has(securityId)).length };
  }

  const pinEntries = [...sourcesByIssuer].sort(([a], [b]) => a.localeCompare(b));
  const receipt = {
    schemaVersion: 1, decision: proof.decision, registrationSha256: sha256(policyBytes), previewSha256: sha256(previewBytes),
    catalogLedgerSha256: sha256(catalogLedger), forecastScope: "November public formation preview. No prices after formation or return outcomes used.",
    sourceEvidenceSha256: sha256(Buffer.from(JSON.stringify(pinEntries))),
    byStatus: Object.fromEntries([...Map.groupBy(pinEntries, ([, { status }]) => status)]
      .sort(([a], [b]) => a.localeCompare(b)).map(([status, issuers]) => [status, issuers.length])),
    coverage: Object.fromEntries([["pooled", coverage(eligible)], ...["large", "mid", "small"].map((size) =>
      [size, coverage(eligible.filter((row) => row.size === size))])]),
  };
  console.log(JSON.stringify(receipt, null, 2));
}
