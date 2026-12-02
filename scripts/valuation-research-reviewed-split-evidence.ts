import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SplitCoverageBatch } from "./valuation-research-checkpoint.ts";
import { sha256 } from "./valuation-research-hash.ts";
import type { latestHostedMarketSplitSnapshot } from "./valuation-research-market-split-archive.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";
import { isSplitBasisSignal } from "./valuation-research-split-csv.ts";

type SplitAssertion = SplitCoverageBatch["rows"][number];
type Authority = { sha256: string; url: string; publisher: "issuer" | "exchange" | "sec";
  coverage: "class-identity" | "split-window" | "both" };
type ReviewedClassWindow = SplitAssertion & {
  schemaVersion: 1; mode: "reviewed-class-split-window"; reviewedAt: string; complete: true;
  authority: Authority[]; excludedMarketSignals?: { date: string; reason: string }[];
};
export type ReviewedSplitBatch = Omit<SplitCoverageBatch, "rows"> & {
  rows: (SplitAssertion & { reviewSha256: string })[];
};

const exchanges = ["nasdaqtrader.com", "nasdaq.com", "nyse.com", "cboe.com"];
const discovery = ["dolthub.com", "yahoo.com", "huggingface.co"];
const atDomain = (host: string, domain: string) => host === domain || host.endsWith("." + domain);

function verifyAuthority(attachment: Authority, issuer: string) {
  const url = new URL(attachment.url);
  assert.ok(url.protocol === "https:" && !url.username && !url.password, "Split review requires direct authority URLs.");
  const host = url.hostname.toLowerCase();
  const sec = atDomain(host, "sec.gov") &&
    (url.pathname.startsWith(`/Archives/edgar/data/${Number(issuer)}/`) || url.pathname === `/submissions/CIK${issuer}.json`);
  const exchange = exchanges.some((domain) => atDomain(host, domain)) && url.pathname !== "/";
  assert.ok(attachment.publisher === "sec" && sec || attachment.publisher === "exchange" && exchange ||
    attachment.publisher === "issuer" && url.pathname !== "/" && !atDomain(host, "sec.gov") && !exchange &&
      !discovery.some((domain) => atDomain(host, domain)), "Split review needs pinned issuer, SEC or exchange evidence.");
}

/** Bind new hosted approvals to class-level review and original authority attachments. */
export function verifyReviewedSplitSources(batch: ReviewedSplitBatch, directory: string, forecasts: readonly ForecastRow[],
  market: Awaited<ReturnType<typeof latestHostedMarketSplitSnapshot>>) {
  const attachments = new Map(batch.supportingFiles.map((item) => [item.sha256, item.name]));
  const security = new Map(forecasts.map((row) => [row.securityId, row]));
  const marketRows = Map.groupBy((market?.splitRows ?? []).filter(isSplitBasisSignal), ({ act_symbol }) => act_symbol);
  function readPinned(hash: string) {
    const name = attachments.get(hash);
    assert.ok(name && /^[\w.-]+$/.test(name) && name !== "." && name !== "..", "A reviewed split source attachment is missing.");
    const bytes = readFileSync(join(directory, name));
    assert.ok(bytes.length && sha256(bytes) === hash, "A reviewed split source attachment changed.");
    return bytes;
  }
  for (const row of batch.rows) {
    assert.match(row.reviewSha256 ?? "", /^[a-f0-9]{64}$/, "Hosted split revisions require a pinned class-level review.");
    const proof = JSON.parse(readPinned(row.reviewSha256).toString("utf8")) as ReviewedClassWindow;
    const { securityId, issuerId, accession, from, through, changes } = row;
    assert.ok(proof.schemaVersion === 1 && proof.mode === "reviewed-class-split-window" && proof.complete === true &&
      proof.securityId === securityId && proof.issuerId === issuerId && proof.accession === accession &&
      proof.from === from && proof.through === through && Date.parse(proof.reviewedAt) >= Date.parse(through) &&
      Date.parse(proof.reviewedAt) <= Date.parse(batch.observedAt),
    "Split review does not attest the exact class, filing and complete interval.");
    assert.deepEqual(proof.changes, changes, "Reviewed split changes differ from the submitted batch.");
    assert.ok(Array.isArray(proof.authority) && proof.authority.some(({ coverage }) => coverage === "both" || coverage === "class-identity") &&
      proof.authority.some(({ coverage }) => coverage === "both" || coverage === "split-window"),
    "Split review needs class-identity and window evidence.");
    for (const authority of proof.authority) {
      assert.notEqual(authority.sha256, row.reviewSha256, "An attestation cannot be its own authority evidence.");
      verifyAuthority(authority, issuerId);
      readPinned(authority.sha256);
    }
    const linked = new Set(proof.authority.filter(({ coverage }) => coverage !== "class-identity").map(({ url }) => url));
    assert.ok(changes.every(({ source }) => linked.has(source)), "A reviewed split change needs its pinned authority source.");
    const forecast = security.get(securityId);
    assert.equal(forecast?.issuerId, issuerId, "The reviewed class differs from its frozen forecast.");
    for (const signal of marketRows.get(forecast.ticker) ?? []) {
      if (signal.ex_date <= from || signal.ex_date > through) continue;
      const matching = changes.some(({ date, newPerOld }) => date === signal.ex_date &&
        Math.abs(newPerOld - Number(signal.to_factor) / Number(signal.for_factor)) < 1e-8);
      assert.ok(matching || proof.excludedMarketSignals?.some(({ date, reason }) => date === signal.ex_date && reason?.trim()),
        "Split review leaves a known market signal unexplained.");
    }
  }
}
