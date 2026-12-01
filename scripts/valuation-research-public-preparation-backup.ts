import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { exchangeDate } from "../src/lib/market-price.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { identitySourceDirectory, identitySourceReceipt, type IdentitySourceDelivery } from "./valuation-research-prospective-identity-sources.ts";
import { publicPreparationDirectory } from "./valuation-research-public-shadow-preparation.ts";
import { loadPublicShadowRegistration, publicShadowQuarterRegistrationFile } from "./valuation-research-public-shadow-registration.ts";

type Scope = ReturnType<typeof loadPublicShadowRegistration>;
export type PreparationBasis = Parameters<typeof publicPreparationDirectory>[1];
type Pin = { source: string; observedAt: string; sha256: string };
const hash = /^[a-f0-9]{64}$/;
const identityReceipt = "identity-intake.json";
const catalogReceipt = "catalog-intake.json";
const firstRoster = "research/valuation/prospective-universe-screen-2026q4.json";
const parse = <T>(raw: Buffer) => JSON.parse(raw.toString("utf8")) as T;

export const preparationBackupMember = /^(?:quarter-registration\.json|(?:decision|decision-backup)\/(?:identity-intake\.json|equity-ledger\.json|catalog-intake\.json|cat-ledger\.json|(?:identity-source-bundle\/)?(?:identity-source-capture\.json|sec-company-tickers-exchange\.json|\d{4}q[1-4]-master\.gz)|issuer-catalogs\/CIK\d{10}\.json\.(?:pin|gz)|fund-sources\/[a-z0-9][a-z0-9_.-]*|(?:ijr|spsm|ijh|mdy)-(?:index\.html|september\.xml)))$/;

export function verifiedPreparationMembers(archive: string, basis: PreparationBasis, scope: Scope,
  kind: "preparation" | "preparation-rehearsal", now: number) {
  const root = publicPreparationDirectory(archive, basis);
  const cutoff = Date.parse(scope.decision.closeAt);
  const members = new Map<string, Buffer>();
  const read = (path: string, expected?: string) => {
    const name = relative(archive, path);
    assert.match(name, preparationBackupMember, name);
    const raw = readFileSync(path);
    if (expected !== undefined) {
      assert.match(expected, hash, name);
      assert.equal(sha256(raw), expected, name);
    }
    members.set(name, raw);
    return raw;
  };
  const identityBytes = read(join(root, identityReceipt));
  const identity = parse<{ observedAt: string; decisionClose: string; ledgerSha256: string; sourceDeliverySha256: string;
    fundSourceReceiptSha256?: string }>(identityBytes);
  const observed = Date.parse(identity.observedAt);
  assert.equal(Date.parse(identity.decisionClose), cutoff);
  assert.ok(observed < cutoff && observed <= now, "Preparation must be observed before the decision cutoff.");
  if (kind === "preparation") {
    assert.equal(exchangeDate(observed), scope.decision.date, "Live backup requires same-session preparation.");
  }
  read(join(root, "equity-ledger.json"), identity.ledgerSha256);

  const deliveryRoot = identitySourceDirectory(root);
  const delivery = parse<IdentitySourceDelivery>(read(join(deliveryRoot, identitySourceReceipt), identity.sourceDeliverySha256));
  assert.equal(delivery.observedAt, identity.observedAt);
  for (const [name, { sha256: expected }] of Object.entries(delivery.sources)) {
    assert.match(name, /^(?:sec-company-tickers-exchange\.json|\d{4}q[1-4]-master\.gz)$/);
    read(join(deliveryRoot, name), expected);
  }
  assert.equal(Object.keys(delivery.sources).length, 3);

  const catalogBytes = read(join(root, catalogReceipt));
  const catalog = parse<{ intakeSha256: string; inputLedgerSha256: string; outputLedgerSha256: string;
    archivedCatalogs: number }>(catalogBytes);
  assert.equal(catalog.intakeSha256, sha256(identityBytes));
  assert.equal(catalog.inputLedgerSha256, identity.ledgerSha256);
  const rows = parse<{ cik: string; catalog: Pin | null }[]>(read(join(root, "cat-ledger.json"), catalog.outputLedgerSha256));
  const issuers = new Map<string, Pin>();
  for (const { cik, catalog: pin } of rows) {
    if (!pin) continue;
    assert.match(cik, /^\d{10}$/);
    if (issuers.has(cik)) assert.deepEqual(pin, issuers.get(cik));
    issuers.set(cik, pin);
  }
  assert.equal(issuers.size, catalog.archivedCatalogs);
  for (const [cik, pin] of issuers) {
    const name = `CIK${cik}.json`;
    assert.equal(pin.source, `https://data.sec.gov/submissions/${name}`);
    const timestamp = Date.parse(pin.observedAt);
    assert.ok(timestamp < cutoff && timestamp <= now);
    assert.deepEqual(parse<Pin>(read(join(root, "issuer-catalogs", name + ".pin"))), pin);
    assert.equal(sha256(gunzipSync(read(join(root, "issuer-catalogs", name + ".gz")))), pin.sha256, name);
  }

  if (scope.quarterly || identity.fundSourceReceiptSha256) {
    const directory = join(root, "fund-sources");
    const fundPin = identity.fundSourceReceiptSha256;
    assert.ok(fundPin && (kind === "preparation-rehearsal" && !scope.quarterly || fundPin === scope.registration.fundRosterReceiptSha256));
    if (scope.quarterly) read(join(archive, publicShadowQuarterRegistrationFile));
    const receipt = parse<{ sources: Record<string, { sha256: string }>; decisionClose: string; observedAt: string }>(
      read(join(directory, "receipt.json"), fundPin));
    assert.equal(Date.parse(receipt.decisionClose), cutoff);
    assert.ok(Date.parse(receipt.observedAt) <= observed);
    for (const [name, { sha256: expected }] of Object.entries(receipt.sources)) {
      assert.match(name, /^[a-z0-9][a-z0-9_.-]*$/);
      read(join(directory, name), expected);
    }
  } else {
    const roster = parse<{ funds: { ticker: string; indexSha256: string; filingSha256: string }[] }>(readFileSync(firstRoster));
    for (const { ticker, indexSha256, filingSha256 } of roster.funds) {
      const name = ticker.toLowerCase();
      read(join(root, name + "-index.html"), indexSha256);
      read(join(root, name + "-september.xml"), filingSha256);
    }
  }
  return { members, verified: { quarter: scope.quarter, basis, decision: scope.decision, entry: scope.entry,
    observedAt: identity.observedAt, catalogReceiptSha256: sha256(catalogBytes), catalogIssuers: issuers.size } };
}
