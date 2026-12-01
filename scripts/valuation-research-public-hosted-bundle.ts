import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { initialCalendarSha256, retainedCalendar } from "./valuation-research-calendar-custody.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { preparationBackupMember, verifiedPreparationMembers } from "./valuation-research-public-preparation-backup.ts";
import { publicPreparationAvailable, publicPreparationDirectory } from "./valuation-research-public-shadow-preparation.ts";
import { loadPublicShadowRegistration, publicShadowQuarterRegistrationFile } from "./valuation-research-public-shadow-registration.ts";

const calendarFile = "research/valuation/prospective-calendar.json";
const maxPackedBytes = 64 * 1024 * 1024;
const maxUnpackedBytes = 96 * 1024 * 1024;
type StoredBundle = { sha256: string; bytes: Buffer };
type Preparation = ReturnType<typeof verifiedPreparationMembers>;
type Basis = Preparation["verified"]["basis"];
type Bundle = { schemaVersion: 1; kind: "hosted-public-preparation"; quarter: string; registrationSha256: string;
  calendarSha256: string; calendarData?: string; verified: Preparation["verified"]; members: Record<string, { sha256: string; data: string }> };

function trustedPreparation(quarter: string, archive: string) {
  const calendarBytes = readFileSync(calendarFile);
  retainedCalendar(initialCalendarSha256, calendarBytes);
  const calendar = readProspectiveCalendar(JSON.parse(calendarBytes.toString("utf8")));
  const scope = loadPublicShadowRegistration(calendar, archive);
  assert.equal(quarter, scope.quarter, "The hosted preparation must use its registered cohort.");
  return { scope, calendarSha256: sha256(calendarBytes), registrationSha256: sha256(scope.primaryBytes) };
}

function verifyRecurringRoster(scope: ReturnType<typeof loadPublicShadowRegistration>, archive: string, basis: Basis) {
  if (!scope.quarterly) return;
  const funds = join(publicPreparationDirectory(archive, basis), "fund-sources");
  let replayed: Buffer;
  try {
    replayed = execFileSync(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      fileURLToPath(new URL("./valuation-research-prospective-fund-sources.ts", import.meta.url)),
      "replay", scope.quarter, funds,
    ], { maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new Error("The recurring fund roster failed replay.");
  }
  assert.deepEqual(replayed, readFileSync(join(funds, "receipt.json")), "The recurring fund roster did not reproduce.");
}

export function packHostedPublicPreparation(quarter: string, archive: string, basis: Basis = "early-backup"): Buffer {
  const { scope, calendarSha256, registrationSha256 } = trustedPreparation(quarter, archive);
  assert.ok(basis === "early-backup" || basis === "regular" && scope.quarterly, "Invalid hosted preparation basis.");
  const { members, verified } = verifiedPreparationMembers(archive, basis, scope, "preparation", Date.now());
  assert.ok(verified.catalogIssuers > 0, "Hosted preparation must include original issuer catalogs.");
  verifyRecurringRoster(scope, archive, basis);
  const bundle: Bundle = { schemaVersion: 1, kind: "hosted-public-preparation", quarter,
    registrationSha256, calendarSha256, calendarData: readFileSync(calendarFile).toString("base64"), verified,
    members: Object.fromEntries([...members].sort(([left], [right]) => left.localeCompare(right))
      .map(([name, bytes]) => [name, { sha256: sha256(bytes), data: bytes.toString("base64") }])) };
  const payload = Buffer.from(encode(bundle));
  assert.ok(payload.length <= maxUnpackedBytes, "Hosted preparation exceeds the restore limit.");
  const bytes = gzipSync(payload);
  assert.ok(bytes.length <= maxPackedBytes, "Hosted preparation exceeds the storage limit.");
  return bytes;
}

function unpack(quarter: string, staging: string, bytes: Buffer) {
  assert.ok(bytes.length > 0 && bytes.length <= maxPackedBytes, "Invalid hosted preparation size.");
  const bundle = JSON.parse(gunzipSync(bytes, { maxOutputLength: maxUnpackedBytes }).toString("utf8")) as Bundle;
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.kind, "hosted-public-preparation");
  assert.equal(bundle.quarter, quarter);
  const basis = bundle.verified.basis;
  assert.ok(basis === "early-backup" || basis === "regular", "Invalid hosted preparation basis.");
  const prefix = publicPreparationDirectory("", basis) + "/";
  for (const [name, member] of Object.entries(bundle.members)) {
    assert.ok((name === publicShadowQuarterRegistrationFile || name.startsWith(prefix)) &&
      preparationBackupMember.test(name), name);
    const raw = Buffer.from(member.data, "base64");
    assert.equal(sha256(raw), member.sha256, name);
    const target = join(staging, name);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, raw, { flag: "wx", mode: 0o600 });
  }
  const { scope, registrationSha256 } = trustedPreparation(quarter, staging);
  assert.ok(basis === "early-backup" || scope.quarterly, "The first cohort uses the original hosted backup basis.");
  assert.equal(bundle.registrationSha256, registrationSha256);
  assert.equal(sha256(retainedCalendar(bundle.calendarSha256, undefined, bundle.calendarData)), bundle.calendarSha256);
  const { members, verified } = verifiedPreparationMembers(staging, basis, scope, "preparation", Date.now());
  assert.ok(verified.catalogIssuers > 0, "Hosted preparation must include original issuer catalogs.");
  verifyRecurringRoster(scope, staging, basis);
  assert.deepEqual(verified, bundle.verified);
  assert.deepEqual([...members.keys()].sort(), Object.keys(bundle.members).sort(), "Unexpected files in the hosted preparation.");
  return basis;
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
  const hasLocalPreparation = () => publicPreparationAvailable(archive, "regular") || publicPreparationAvailable(archive, "early-backup");
  if (hasLocalPreparation()) return false;
  assert.equal(sha256(stored.bytes), stored.sha256, "Hosted preparation checksum mismatch.");
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(archive, ".hosted-preparation-"));
  try {
    const basis = unpack(quarter, staging, stored.bytes);
    if (hasLocalPreparation()) return false;
    const registration = join(staging, publicShadowQuarterRegistrationFile);
    const localRegistration = join(archive, publicShadowQuarterRegistrationFile);
    if (existsSync(registration)) {
      try {
        linkSync(registration, localRegistration);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        assert.ok(lstatSync(localRegistration).isFile(), "The local quarterly registration must be a regular file.");
        assert.deepEqual(readFileSync(localRegistration), readFileSync(registration),
          "Hosted preparation conflicts with the local quarterly registration.");
      }
    } else {
      assert.ok(!existsSync(localRegistration), "Hosted preparation conflicts with the local quarterly registration.");
    }
    const destination = publicPreparationDirectory(archive, basis);
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      // Preserve evidence from an interrupted local capture for inspection.
      const incomplete = mkdtempSync(join(archive, ".incomplete-local-preparation-"));
      renameSync(destination, publicPreparationDirectory(incomplete, basis));
    }
    renameSync(publicPreparationDirectory(staging, basis), destination);
    return true;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
