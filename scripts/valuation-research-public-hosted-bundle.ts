import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { preparationBackupMember, verifiedPreparationMembers } from "./valuation-research-public-preparation-backup.ts";
import { publicPreparationAvailable, publicPreparationDirectory } from "./valuation-research-public-shadow-preparation.ts";
import { loadPublicShadowRegistration } from "./valuation-research-public-shadow-registration.ts";

const basis = "early-backup";
const calendarFile = "research/valuation/prospective-calendar.json";
const maxPackedBytes = 64 * 1024 * 1024;
const maxUnpackedBytes = 96 * 1024 * 1024;
type StoredBundle = { sha256: string; bytes: Buffer };
type Preparation = ReturnType<typeof verifiedPreparationMembers>;
type Bundle = { schemaVersion: 1; kind: "hosted-public-preparation"; quarter: string; registrationSha256: string;
  calendarSha256: string; verified: Preparation["verified"]; members: Record<string, { sha256: string; data: string }> };

function trustedPreparation(quarter: string) {
  const calendarBytes = readFileSync(calendarFile);
  const calendar = readProspectiveCalendar(JSON.parse(calendarBytes.toString("utf8")));
  const scope = loadPublicShadowRegistration(calendar);
  assert.equal(quarter, scope.quarter, "The hosted preparation must use the registered four-fund cohort.");
  return { scope, calendarSha256: sha256(calendarBytes), registrationSha256: sha256(scope.primaryBytes) };
}

export function packHostedPublicPreparation(quarter: string, archive: string): Buffer {
  const { scope, calendarSha256, registrationSha256 } = trustedPreparation(quarter);
  const { members, verified } = verifiedPreparationMembers(archive, basis, scope, "preparation", Date.now());
  assert.ok(verified.catalogIssuers > 0, "Hosted preparation must include original issuer catalogs.");
  const bundle: Bundle = { schemaVersion: 1, kind: "hosted-public-preparation", quarter,
    registrationSha256, calendarSha256, verified,
    members: Object.fromEntries([...members].sort(([left], [right]) => left.localeCompare(right))
      .map(([name, bytes]) => [name, { sha256: sha256(bytes), data: bytes.toString("base64") }])) };
  const payload = Buffer.from(encode(bundle));
  assert.ok(payload.length <= maxUnpackedBytes, "Hosted preparation exceeds the restore limit.");
  const bytes = gzipSync(payload);
  assert.ok(bytes.length <= maxPackedBytes, "Hosted preparation exceeds the storage limit.");
  return bytes;
}

function unpack(quarter: string, staging: string, bytes: Buffer) {
  const { scope, calendarSha256, registrationSha256 } = trustedPreparation(quarter);
  assert.ok(bytes.length > 0 && bytes.length <= maxPackedBytes, "Invalid hosted preparation size.");
  const bundle = JSON.parse(gunzipSync(bytes, { maxOutputLength: maxUnpackedBytes }).toString("utf8")) as Bundle;
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.kind, "hosted-public-preparation");
  assert.equal(bundle.quarter, quarter);
  assert.equal(bundle.registrationSha256, registrationSha256);
  assert.equal(bundle.calendarSha256, calendarSha256);
  for (const [name, member] of Object.entries(bundle.members)) {
    assert.ok(name.startsWith("decision-backup/") && preparationBackupMember.test(name), name);
    const raw = Buffer.from(member.data, "base64");
    assert.equal(sha256(raw), member.sha256, name);
    const target = join(staging, name);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, raw, { flag: "wx", mode: 0o600 });
  }
  const { members, verified } = verifiedPreparationMembers(staging, basis, scope, "preparation", Date.now());
  assert.ok(verified.catalogIssuers > 0, "Hosted preparation must include original issuer catalogs.");
  assert.deepEqual(verified, bundle.verified);
  assert.deepEqual([...members.keys()].sort(), Object.keys(bundle.members).sort(), "Unexpected files in the hosted preparation.");
}

export function validateHostedPublicPreparation(quarter: string, bytes: Buffer): void {
  const staging = mkdtempSync(join(tmpdir(), "amber-hosted-preparation-"));
  try {
    unpack(quarter, staging, bytes);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function installHostedPublicPreparation(quarter: string, archive: string, stored: StoredBundle): boolean {
  const hasLocalPreparation = () => publicPreparationAvailable(archive, "regular") || publicPreparationAvailable(archive, basis);
  if (hasLocalPreparation()) return false;
  assert.equal(sha256(stored.bytes), stored.sha256, "Hosted preparation checksum mismatch.");
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(archive, ".hosted-preparation-"));
  try {
    unpack(quarter, staging, stored.bytes);
    if (hasLocalPreparation()) return false;
    const destination = publicPreparationDirectory(archive, basis);
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      // Preserve evidence from an interrupted local capture for inspection.
      const incomplete = mkdtempSync(join(archive, ".incomplete-local-preparation-"));
      renameSync(destination, join(incomplete, "decision-backup"));
    }
    renameSync(publicPreparationDirectory(staging, basis), destination);
    return true;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
