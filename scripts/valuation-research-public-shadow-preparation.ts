import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { identitySourceDirectory, identitySourceReceipt } from "./valuation-research-prospective-identity-sources.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

export const publicPreparationReceipt = "public-preparation-selection.json";
export const publicPreparationWindow = 4 * 3_600_000;
type Basis = "regular" | "early-backup";
type Selection = { schemaVersion: 1; decision: ExchangeSession; basis: Basis; observedAt: string;
  identityReceiptSha256: string; catalogReceiptSha256: string };

export function publicPreparationDirectory(archive: string, basis: Basis) {
  return join(archive, basis === "regular" ? "decision" : "decision-backup");
}

export function publicPreparationAvailable(archive: string, basis: Basis) {
  return existsSync(join(publicPreparationDirectory(archive, basis), "catalog-intake.json"));
}

function preparationEvidence(root: string, basis: Basis, decision: ExchangeSession): Selection {
  const identityBytes = readFileSync(join(root, "identity-intake.json"));
  const catalogBytes = readFileSync(join(root, "catalog-intake.json"));
  const identity = JSON.parse(identityBytes.toString("utf8")) as {
    decisionClose: string; observedAt: string; sourceDeliverySha256: string; ledgerSha256: string;
  };
  const catalog = JSON.parse(catalogBytes.toString("utf8")) as { intakeSha256: string; outputLedgerSha256: string };
  const close = Date.parse(decision.closeAt);
  const observed = Date.parse(identity.observedAt);
  assert.equal(Date.parse(identity.decisionClose), close);
  assert.ok(observed < close && exchangeDate(observed) === decision.date,
    "Public preparation must be observed on the formation session before its close.");
  assert.equal(sha256(readFileSync(join(identitySourceDirectory(root), identitySourceReceipt))), identity.sourceDeliverySha256);
  assert.equal(sha256(readFileSync(join(root, "equity-ledger.json"))), identity.ledgerSha256);
  assert.equal(catalog.intakeSha256, sha256(identityBytes));
  assert.equal(catalog.outputLedgerSha256, sha256(readFileSync(join(root, "cat-ledger.json"))));
  return { schemaVersion: 1, decision, basis, observedAt: identity.observedAt, identityReceiptSha256: catalog.intakeSha256,
    catalogReceiptSha256: sha256(catalogBytes) };
}

export function selectPublicPreparation(archive: string, decision: ExchangeSession, now: number) {
  assert.ok(now > Date.parse(decision.closeAt), "Choose the public preparation after the formation close.");
  const target = publicPreparationDirectory(archive, "regular");
  const path = join(target, publicPreparationReceipt);
  if (existsSync(path)) {
    const selection = JSON.parse(readFileSync(path, "utf8")) as Selection;
    assert.ok(selection.basis === "regular" || selection.basis === "early-backup");
    const root = publicPreparationDirectory(archive, selection.basis);
    assert.deepEqual(selection, preparationEvidence(root, selection.basis, decision));
    return { root, path, selection };
  }
  const basis = publicPreparationAvailable(archive, "regular") ? "regular" : "early-backup";
  if (!publicPreparationAvailable(archive, basis)) return null;
  const root = publicPreparationDirectory(archive, basis);
  const selection = preparationEvidence(root, basis, decision);
  return { root, path, selection };
}

export function retainPublicPreparation(pinned: NonNullable<ReturnType<typeof selectPublicPreparation>>) {
  if (existsSync(pinned.path)) return;
  const directory = dirname(pinned.path);
  const temporary = mkdtempSync(join(directory, ".preparation-"));
  try {
    const staged = join(temporary, "selection.json");
    writeFileSync(staged, encode(pinned.selection), { flag: "wx", mode: 0o600 });
    // Never replace a previously selected delivery.
    linkSync(staged, pinned.path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
