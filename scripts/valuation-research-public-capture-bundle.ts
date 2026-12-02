import assert from "node:assert/strict";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { initialCalendarSha256, retainedCalendar } from "./valuation-research-calendar-custody.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { loadPublicShadowRegistration, publicShadowQuarterRegistrationFile } from "./valuation-research-public-shadow-registration.ts";
import { verifiedPreparationMembers } from "./valuation-research-public-preparation-backup.ts";
import { publicPreparationAvailable } from "./valuation-research-public-shadow-preparation.ts";
import { mergePublicEntryAttempts, readPublicShadowEntryAttempts } from "./valuation-research-public-shadow-entry-merge.ts";

export type PublicCaptureKind = "decision-attempt" | "decision" | "entry";
export type PublicCaptureManifest = Record<string, string>;
// The caller supplies these bytes from a separately verified preparation, never from the capture being restored.
export type PublicCaptureTrust = { calendarBytes: Buffer; quarterRegistrationBytes: Buffer };
type Stored = { sha256: string; bytes: Buffer };
type Envelope = {
  schemaVersion: 1; kind: PublicCaptureKind; quarter: string; registrationSha256: string; calendarSha256: string;
  quarterRegistrationSha256?: string; calendarData?: string;
  baseline: PublicCaptureManifest; manifest: PublicCaptureManifest; blobs: Record<string, string>;
};

const roots = ["decision", "decision-backup", "entry"];
const digestPattern = /^[a-f0-9]{64}$/;
const maxPackedBytes = 128 * 1024 * 1024;
const maxUnpackedBytes = 384 * 1024 * 1024;
const calendarFile = "research/valuation/prospective-calendar.json";
const rosterFile = "research/valuation/prospective-universe-screen-2026q4.json";

function registration(quarter: string, trust?: PublicCaptureTrust) {
  const bytes = trust?.calendarBytes ?? readFileSync(calendarFile);
  retainedCalendar(initialCalendarSha256, bytes);
  const calendar = readProspectiveCalendar(JSON.parse(bytes.toString("utf8")));
  const root = trust ? mkdtempSync(join(tmpdir(), "amber-capture-trust-")) : null;
  try {
    if (root && trust) writeFileSync(join(root, publicShadowQuarterRegistrationFile), trust.quarterRegistrationBytes, { mode: 0o600 });
    const scope = loadPublicShadowRegistration(calendar, root ?? undefined);
    assert.equal(quarter, scope.quarter, trust
      ? "Capture must belong to the independently registered quarterly cohort."
      : "Capture must belong to the registered four-fund cohort.");
    if (trust) assert.ok(scope.quarterly, "A quarterly capture requires a registered quarterly preparation.");
    return { scope, calendarSha256: sha256(bytes), registrationSha256: sha256(scope.primaryBytes),
      ...(trust ? { quarterRegistrationSha256: sha256(trust.quarterRegistrationBytes) } : {}) };
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

function safePath(name: string) {
  if (name === publicShadowQuarterRegistrationFile) return true;
  const parts = name.split("/");
  return parts.length >= 2 && roots.includes(parts[0]) && parts.every((part) =>
    /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part) && part !== "." && part !== ".." && !part.endsWith(".part"));
}

function fundDigests() {
  const roster = JSON.parse(readFileSync(rosterFile, "utf8")) as {
    funds: { ticker: string; indexSha256: string; filingSha256: string }[];
  };
  return new Map(roster.funds.flatMap(({ ticker, indexSha256, filingSha256 }) => {
    const name = ticker.toLowerCase();
    return [[`${name}-index.html`, indexSha256], [`${name}-september.xml`, filingSha256]];
  }));
}

function captureFiles(archive: string) {
  const absolute = resolve(archive);
  const resolvedRoot = realpathSync(absolute);
  const funds = fundDigests();
  const files = new Map<string, Buffer>();
  function walk(path: string, name: string) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      const target = realpathSync(path);
      const inside = target.startsWith(resolvedRoot + sep);
      assert.ok(statSync(path).isFile(), `Capture directory symlink is not portable: ${name}`);
      const raw = readFileSync(path);
      if (!inside) {
        const parts = name.split("/");
        const expected = !existsSync(join(absolute, publicShadowQuarterRegistrationFile)) &&
          parts.length === 2 && ["decision", "decision-backup"].includes(parts[0]) && funds.get(parts[1]);
        assert.ok(expected && sha256(raw) === expected, `Capture symlink escapes the archive: ${name}`);
      }
      files.set(name, raw);
    } else if (stat.isDirectory()) {
      for (const child of readdirSync(path).sort()) {
        if (child.startsWith(".") || child.endsWith(".part")) continue;
        if ((child.endsWith(".observed") || child.endsWith(".retained")) &&
            !existsSync(join(path, child.replace(/\.(observed|retained)$/, ".json")))) continue;
        const childName = `${name}/${child}`;
        assert.ok(safePath(childName), `Unsafe capture path: ${childName}`);
        walk(join(path, child), childName);
      }
    } else {
      assert.ok(stat.isFile(), `Unsupported capture file: ${name}`);
      files.set(name, readFileSync(path));
    }
  }
  if (existsSync(join(absolute, publicShadowQuarterRegistrationFile))) {
    walk(join(absolute, publicShadowQuarterRegistrationFile), publicShadowQuarterRegistrationFile);
  }
  for (const name of roots) if (existsSync(join(absolute, name))) walk(join(absolute, name), name);
  return files;
}

export function capturePublicSnapshotManifest(archive: string): PublicCaptureManifest {
  return Object.fromEntries([...captureFiles(archive)].map(([name, bytes]) => [name, sha256(bytes)]));
}

function checkManifest(manifest: PublicCaptureManifest) {
  assert.ok(manifest && typeof manifest === "object" && !Array.isArray(manifest));
  for (const [name, hash] of Object.entries(manifest)) {
    assert.ok(safePath(name) && digestPattern.test(hash), `Invalid capture manifest member: ${name}`);
  }
}

function checkPhase(kind: PublicCaptureKind, baseline: PublicCaptureManifest, manifest: PublicCaptureManifest) {
  assert.ok(["decision-attempt", "decision", "entry"].includes(kind), "Invalid capture phase.");
  const forecast = "decision/steps/forecast/decision-forecast-ledger.json";
  const receipt = "decision/steps/forecast/decision-forecast-intake.json";
  if (kind !== "decision-attempt") {
    assert.ok(manifest[forecast] && manifest[receipt], "Capture lacks the frozen decision and its receipt.");
  }
  if (kind === "entry") {
    assert.ok(baseline[forecast] && baseline[receipt], "Entry capture requires the prior frozen decision.");
    assert.ok(Object.keys(manifest).some((name) => name.startsWith("entry/")), "Entry capture requires entry evidence.");
  }
}

function checkQuarterSources(manifest: PublicCaptureManifest, trust?: PublicCaptureTrust) {
  if (!trust) return;
  const { fundReceipt } = JSON.parse(trust.quarterRegistrationBytes.toString("utf8")) as {
    fundReceipt: { sources: Record<string, { sha256: string }> };
  };
  const receiptHash = sha256(JSON.stringify(fundReceipt, null, 2) + "\n");
  const prepared = ["decision", "decision-backup"].filter((root) => manifest[`${root}/catalog-intake.json`]);
  assert.ok(prepared.length, "Quarterly capture requires a completed preparation.");
  for (const root of prepared) {
    assert.equal(manifest[`${root}/fund-sources/receipt.json`], receiptHash, "Quarterly fund receipt is missing or changed.");
    for (const [name, { sha256: hash }] of Object.entries(fundReceipt.sources)) {
      assert.match(name, /^[a-z0-9][a-z0-9_.-]*$/);
      assert.equal(manifest[`${root}/fund-sources/${name}`], hash, `Quarterly fund source is missing or changed: ${name}`);
    }
  }
}

function checkEnvelope(quarter: string, kind: PublicCaptureKind, bytes: Buffer, trust?: PublicCaptureTrust): Envelope {
  const trusted = registration(quarter, trust);
  assert.ok(bytes.length > 0 && bytes.length <= maxPackedBytes, "Invalid capture bundle size.");
  const bundle = JSON.parse(gunzipSync(bytes, { maxOutputLength: maxUnpackedBytes }).toString("utf8")) as Envelope;
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.kind, kind);
  assert.equal(bundle.quarter, quarter);
  assert.equal(bundle.registrationSha256, trusted.registrationSha256);
  assert.equal(sha256(retainedCalendar(bundle.calendarSha256, trust?.calendarBytes, bundle.calendarData)), bundle.calendarSha256);
  assert.equal(bundle.quarterRegistrationSha256, trusted.quarterRegistrationSha256);
  checkManifest(bundle.baseline);
  checkManifest(bundle.manifest);
  assert.equal(bundle.manifest[publicShadowQuarterRegistrationFile], trusted.quarterRegistrationSha256,
    "Capture must carry the independently verified quarterly registration.");
  if (Object.keys(bundle.baseline).length && trust) {
    assert.equal(bundle.baseline[publicShadowQuarterRegistrationFile], trusted.quarterRegistrationSha256,
      "Prior capture must use the same quarterly registration.");
  }
  checkQuarterSources(bundle.manifest, trust);
  for (const [name, hash] of Object.entries(bundle.baseline)) {
    assert.equal(bundle.manifest[name], hash, `Capture changed an existing archived file: ${name}`);
  }
  checkPhase(kind, bundle.baseline, bundle.manifest);
  const existing = new Set(Object.values(bundle.baseline));
  const required = new Set(Object.values(bundle.manifest).filter((hash) => !existing.has(hash)));
  assert.deepEqual(Object.keys(bundle.blobs).sort(), [...required].sort(), "Capture bundle does not contain its exact new objects.");
  for (const [hash, encoded] of Object.entries(bundle.blobs)) {
    assert.match(hash, digestPattern);
    assert.equal(sha256(Buffer.from(encoded, "base64")), hash, `Capture object failed verification: ${hash}`);
  }
  return bundle;
}

export function packPublicCaptureBundle(quarter: string, archive: string, kind: PublicCaptureKind,
  baseline: PublicCaptureManifest = {}, trust?: PublicCaptureTrust): Buffer {
  const trusted = registration(quarter, trust);
  const files = captureFiles(archive);
  const manifest = Object.fromEntries([...files].map(([name, bytes]) => [name, sha256(bytes)]));
  checkManifest(baseline);
  assert.equal(manifest[publicShadowQuarterRegistrationFile], trusted.quarterRegistrationSha256,
    "Capture must carry the independently verified quarterly registration.");
  if (Object.keys(baseline).length && trust) assert.equal(baseline[publicShadowQuarterRegistrationFile], trusted.quarterRegistrationSha256);
  checkQuarterSources(manifest, trust);
  for (const [name, hash] of Object.entries(baseline)) {
    assert.equal(manifest[name], hash, `Capture changed an existing archived file: ${name}`);
  }
  checkPhase(kind, baseline, manifest);
  verifyMaterialized(quarter, kind, archive, manifest, trust);
  const previous = new Set(Object.values(baseline));
  const blobs: Record<string, string> = {};
  for (const [name, bytes] of files) {
    const hash = manifest[name];
    if (!previous.has(hash)) blobs[hash] = bytes.toString("base64");
  }
  const bundle: Envelope = { schemaVersion: 1, kind, quarter, registrationSha256: trusted.registrationSha256,
    calendarSha256: trusted.calendarSha256, calendarData: (trust?.calendarBytes ?? readFileSync(calendarFile)).toString("base64"),
    ...(trusted.quarterRegistrationSha256 ? { quarterRegistrationSha256: trusted.quarterRegistrationSha256 } : {}),
    baseline, manifest, blobs };
  const raw = Buffer.from(encode(bundle));
  assert.ok(raw.length <= maxUnpackedBytes, "Capture exceeds the unpacked size limit.");
  const packed = gzipSync(raw);
  assert.ok(packed.length <= maxPackedBytes, "Capture exceeds the packed size limit.");
  return packed;
}

export function validatePublicCaptureBundle(quarter: string, kind: PublicCaptureKind, bytes: Buffer, trust?: PublicCaptureTrust) {
  const bundle = checkEnvelope(quarter, kind, bytes, trust);
  const digest = (manifest: PublicCaptureManifest) =>
    sha256(encode(Object.fromEntries(Object.entries(manifest).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))));
  return { baselineSha256: digest(bundle.baseline), manifestSha256: digest(bundle.manifest) };
}

function assertPortableParents(root: string, name: string) {
  const parts = name.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    if (existsSync(current)) {
      const stat = lstatSync(current);
      assert.ok(!stat.isSymbolicLink() && stat.isDirectory(), `Capture destination is not a directory: ${name}`);
    } else mkdirSync(current, { mode: 0o700 });
  }
}

function verifiedExisting(root: string, name: string, hash: string) {
  const path = join(root, name);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    const target = realpathSync(path);
    const inside = target.startsWith(root + sep);
    if (!inside) {
      const parts = name.split("/");
      const expected = !existsSync(join(root, publicShadowQuarterRegistrationFile)) &&
        parts.length === 2 && ["decision", "decision-backup"].includes(parts[0]) && fundDigests().get(parts[1]);
      assert.equal(expected, hash, `Capture symlink escapes the archive: ${name}`);
    }
    assert.ok(statSync(path).isFile(), `Capture link is not a file: ${name}`);
  } else assert.ok(stat.isFile(), `Capture member is not a file: ${name}`);
  assert.equal(sha256(readFileSync(path)), hash, `Capture conflicts with local evidence: ${name}`);
  return realpathSync(path);
}

function verifyMaterialized(quarter: string, kind: PublicCaptureKind, archive: string, manifest: PublicCaptureManifest,
  trust?: PublicCaptureTrust) {
  const { scope, quarterRegistrationSha256 } = registration(quarter, trust);
  assert.equal(manifest[publicShadowQuarterRegistrationFile], quarterRegistrationSha256);
  const close = kind === "entry" ? scope.entry.closeAt : scope.decision.closeAt;
  assert.ok(Date.now() > Date.parse(close), "The capture session has not closed.");
  const prepared = (["regular", "early-backup"] as const).filter((basis) => publicPreparationAvailable(archive, basis));
  assert.ok(prepared.length, "Capture requires a completed pre-close preparation.");
  for (const basis of prepared) verifiedPreparationMembers(archive, basis, scope, "preparation", Date.now());

  const ledgers: Record<string, [string, string]> = {
    "identity-intake.json": ["equity-ledger.json", "ledgerSha256"],
    "catalog-intake.json": ["cat-ledger.json", "outputLedgerSha256"],
    "financial-report.json": ["financial-ledger.json", "outputLedgerSha256"],
    "share-intake.json": ["share-ledger.json", "outputLedgerSha256"],
    "cta-intake.json": ["cta-ledger.json", "quoteLedgerSha256"],
    "nasdaq-intake.json": ["nasdaq-ledger.json", "quoteLedgerSha256"],
    "nasdaq-official-intake.json": ["nasdaq-official-ledger.json", "quoteLedgerSha256"],
    "quote-crosscheck-official-intake.json": ["quote-crosscheck-official-ledger.json", "ledgerSha256"],
    "preview-intake.json": ["preview-ledger.json", "forecastLedgerSha256"],
    "decision-forecast-intake.json": ["decision-forecast-ledger.json", "forecastLedgerSha256"],
    "entry-intake.json": ["entry-ledger.json", "entryLedgerSha256"],
  };
  for (const name of Object.keys(manifest)) {
    const file = name.split("/").at(-1)!;
    const pair = ledgers[file];
    if (!pair) continue;
    const receipt = JSON.parse(readFileSync(join(archive, name), "utf8"));
    const ledger = join(dirname(name), pair[0]);
    assert.equal(manifest[ledger], receipt[pair[1]], `Capture receipt does not match its ledger: ${name}`);
    const entryReceipt = file === "entry-intake.json";
    if (receipt.decision) {
      const expected = name.startsWith("entry/") && !entryReceipt ? scope.entry : scope.decision;
      assert.deepEqual(receipt.decision, expected, `Capture receipt uses the wrong session: ${name}`);
    }
    const step = name.match(/^(.*)\/steps\/[^/]+\/[^/]+$/);
    const base = step ? step[1] : dirname(name);
    const sources = receipt.shaBySource as Record<string, string> | undefined;
    for (const [source, hash] of Object.entries(sources ?? {})) {
      assert.ok(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(source));
      assert.equal(manifest[`${base}/${source}`], hash, `Capture source does not match its receipt: ${name}`);
    }
    const references: Record<string, string> = {
      catalogReceiptSha256: "catalog-intake.json", financialReceiptSha256: "financial-report.json",
      shareReceiptSha256: "share-intake.json", ctaReceiptSha256: "cta-intake.json",
      displayVolumeReceiptSha256: "nasdaq-intake.json", formationShareReceiptSha256: "share-intake.json",
      forecastReceiptSha256: "decision-forecast-intake.json", decisionLedgerSha256: "decision-forecast-ledger.json",
      entryReceiptSha256: "quote-crosscheck-official-intake.json",
      sourceQuoteLedgerSha256: "quote-crosscheck-official-ledger.json",
      sourceListingDirectorySha256: "sec-closing-listing-directory.json",
    };
    if (entryReceipt) {
      for (const field of ["forecastReceiptSha256", "entryReceiptSha256", "sourceQuoteLedgerSha256"]) {
        assert.match(receipt[field] ?? "", digestPattern, `Entry capture is missing its source pin: ${field}`);
      }
    }
    for (const [field, source] of Object.entries(references)) {
      const hash = receipt[field];
      if (hash === undefined) continue;
      assert.ok(Object.entries(manifest).some(([path, digest]) => path.endsWith("/" + source) && digest === hash),
        `Capture is missing a referenced source: ${name}`);
    }
    if (file === "cta-intake.json") {
      const day = receipt.decision.date.replaceAll("-", "");
      const sourceBase = base.replace(/\/price-attempts\/attempt-[A-Za-z0-9]+$/, "");
      const sourcePath = `${sourceBase}/${day}.csv.gz`;
      assert.ok(manifest[sourcePath], `Capture is missing its CTA response: ${name}`);
      const raw = gunzipSync(readFileSync(join(archive, sourcePath)));
      assert.equal(sha256(raw), receipt.source.sha256);
      assert.equal(raw.length, receipt.source.uncompressedBytes);
      if (receipt.source.deliverySha256) {
        assert.equal(manifest[`${sourceBase}/${day}.cta-source.json`], receipt.source.deliverySha256);
      }
    }
    if (["nasdaq-intake.json", "nasdaq-official-intake.json", "quote-crosscheck-official-intake.json"].includes(file)) {
      const rows = JSON.parse(readFileSync(join(archive, ledger), "utf8")) as {
        ticker: string; securityId: string; responseSha256?: string | null; sourceSha256?: string | null; observedAt?: string;
      }[];
      const date = receipt.decision.date as string;
      for (const row of rows) {
        const digest = file.startsWith("nasdaq") ? row.responseSha256 : row.sourceSha256;
        if (!digest) continue;
        const source = file === "nasdaq-intake.json" ? `nasdaq-close-display-${date}/${row.ticker}.json` :
          file === "nasdaq-official-intake.json" ? `nasdaq-close-official-${date}/${row.ticker}.json` :
            `yahoo-share-continuity-${date}/${row.securityId.replace(":", "-")}.json`;
        assert.ok(source.split("/").every((part) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part)));
        assert.equal(manifest[`${base}/${source}`], digest, `Capture raw response differs from its ledger: ${name}`);
        if (file === "nasdaq-official-intake.json") {
          assert.ok(row.observedAt);
          const observed = `${base}/nasdaq-close-official-${date}/${row.ticker}.observed`;
          assert.equal(readFileSync(join(archive, observed), "utf8").trim(), row.observedAt);
          assert.ok(Date.parse(row.observedAt) > Date.parse(receipt.decision.closeAt) && Date.parse(row.observedAt) <= Date.now());
        }
      }
    }
  }
  const forecast = join(archive, "decision/steps/forecast/decision-forecast-ledger.json");
  const receipt = join(archive, "decision/steps/forecast/decision-forecast-intake.json");
  if (kind !== "decision-attempt" || existsSync(forecast) || existsSync(receipt)) {
    const raw = readFileSync(forecast);
    const proof = JSON.parse(readFileSync(receipt, "utf8"));
    const ledger = JSON.parse(raw.toString("utf8"));
    assert.equal(sha256(raw), proof.forecastLedgerSha256);
    assert.deepEqual(proof.decision, scope.decision);
    assert.deepEqual(ledger.freeze.entry, scope.entry);
    assert.equal(ledger.freeze.shadowRegistrationSha256, sha256(scope.primaryBytes));
    assert.equal(ledger.freeze.frozenAt, proof.frozenAt);
    assert.equal(ledger.freeze.futureFairValueVersion, proof.futureFairValueVersion);
    if (proof.futureFairValueVersion !== undefined) {
      assert.equal(proof.futureFairValueVersion, 1);
      assert.ok(ledger.rows.length && ledger.rows.every((row: { futureFairValue?: unknown }) => row.futureFairValue),
        "The forecast ledger is missing frozen future fair values.");
    }
    assert.ok(Date.parse(proof.frozenAt) > Date.parse(scope.decision.closeAt) &&
      Date.parse(proof.frozenAt) < Date.parse(scope.entry.closeAt) && Date.parse(proof.frozenAt) <= Date.now());
    if (kind === "entry") {
      const entries = readPublicShadowEntryAttempts(join(archive, "entry"), sha256(raw));
      if (!entries.length) return;
      const merged = mergePublicEntryAttempts(entries);
      assert.deepEqual(merged.decision, scope.decision);
      assert.deepEqual(merged.entry, scope.entry);
      assert.ok(merged.entries.length && Object.values(merged.portfolios).some(({ intended }) => intended.length),
        "Entry capture requires frozen selected positions.");
      const frozenRows = new Map<string, string>(ledger.rows.map((row: { securityId: string; ticker: string }) => [row.securityId, row.ticker]));
      assert.equal(frozenRows.size, ledger.rows.length, "Frozen forecast repeats a security.");
      for (const row of merged.entries) {
        assert.equal(row.ticker, frozenRows.get(row.securityId), "Entry does not match the frozen security.");
        assert.ok(["filled", "verified-unfilled", "unresolved"].includes(row.status), "Invalid entry status.");
      }
    }
  }
}

export function installPublicCaptureBundle(quarter: string, archive: string, stored: Stored,
  kind: PublicCaptureKind, trust?: PublicCaptureTrust): PublicCaptureManifest {
  assert.equal(sha256(stored.bytes), stored.sha256, "Capture bundle checksum mismatch.");
  const bundle = checkEnvelope(quarter, kind, stored.bytes, trust);
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  const root = realpathSync(archive);
  const staging = mkdtempSync(join(root, ".public-capture-"));
  try {
    const sources = new Map<string, string>();
    for (const [name, hash] of Object.entries(bundle.baseline)) {
      const file = join(root, name);
      assertPortableParents(root, name);
      assert.ok(existsSync(file), `Missing prior capture member: ${name}`);
      sources.set(hash, verifiedExisting(root, name, hash));
    }
    for (const [hash, encoded] of Object.entries(bundle.blobs)) {
      const file = join(staging, hash);
      writeFileSync(file, Buffer.from(encoded, "base64"), { flag: "wx", mode: 0o600 });
      sources.set(hash, file);
    }
    for (const [name, hash] of Object.entries(bundle.manifest)) {
      const source = sources.get(hash);
      assert.ok(source, `Missing capture object: ${hash}`);
      const target = join(staging, "materialized", name);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      linkSync(source, target);
    }
    const assembled = join(staging, "materialized");
    verifyMaterialized(quarter, kind, assembled, bundle.manifest, trust);
    for (const [name, hash] of Object.entries(bundle.manifest)) {
      assertPortableParents(root, name);
      const target = join(root, name);
      if (existsSync(target)) verifiedExisting(root, name, hash);
    }
    for (const name of Object.keys(bundle.manifest)) {
      const target = join(root, name);
      if (!existsSync(target)) linkSync(join(assembled, name), target);
    }
    return bundle.manifest;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
