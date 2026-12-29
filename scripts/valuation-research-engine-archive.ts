import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { collectImportedFiles, withTsSourceParser } from "./ts-source-parse.ts";
import { encode, sha256 } from "./valuation-research-hash.ts";
export { encode, sha256 } from "./valuation-research-hash.ts";

export type EngineManifest = Record<string, string>;
type EngineArchive = { schemaVersion: 1; files: Record<string, string> };
export type EngineBundle = { bytes: Buffer; files: EngineManifest };


function inSource(root: string, file: string) {
  const path = relative(root, file);
  if (isAbsolute(path) || path === ".." || path.startsWith("../") || path.length === 0) {
    throw new Error("Frozen valuation code must stay under its source directory.");
  }
  return path;
}

export function captureEngine(root: string, entries: string[]): EngineBundle {
  const directory = realpathSync(root);
  const sources = new Map<string, Buffer>();
  withTsSourceParser((parse) => {
    function visit(file: string) {
      const resolved = realpathSync(file);
      const key = inSource(directory, resolved);
      if (sources.has(key)) return;
      const bytes = readFileSync(resolved);
      sources.set(key, bytes);
      if (!/\.tsx?$/.test(key)) return;
      for (const fileName of collectImportedFiles(parse, key, bytes.toString("utf8"))) {
        if (!fileName.startsWith(".")) throw new Error(`Engine import requires a separately frozen dependency: ${fileName}.`);
        visit(resolve(dirname(resolved), fileName));
      }
    }
    for (const item of entries) visit(resolve(directory, item));
  });
  const items = [...sources].sort(([a], [b]) => a.localeCompare(b));
  return {
    bytes: gzipSync(encode({ schemaVersion: 1, files: Object.fromEntries(items.map(([path, bytes]) => [path, bytes.toString("base64")])) }), { level: 9 }),
    files: Object.fromEntries(items.map(([path, bytes]) => [path, sha256(bytes)])),
  };
}

export async function withFrozenEngine<T>(artifact: EngineBundle, execute: (source: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(resolve(tmpdir(), "amber-frozen-engine-"));
  try {
    const archive = JSON.parse(gunzipSync(artifact.bytes).toString("utf8")) as EngineArchive;
    if (archive.schemaVersion !== 1 || !archive.files || Object.keys(archive.files).length !== Object.keys(artifact.files).length) {
      throw new Error("The frozen engine archive differs from its manifest.");
    }
    for (const [file, hash] of Object.entries(artifact.files)) {
      const target = resolve(directory, file);
      if (inSource(directory, target) !== file) throw new Error("Invalid frozen engine source path.");
      const packed = archive.files[file];
      if (!packed) throw new Error(`Missing frozen engine file: ${file}.`);
      const bytes = Buffer.from(packed, "base64");
      if (sha256(bytes) !== hash) throw new Error(`Frozen engine hash mismatch: ${file}.`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes, { flag: "wx" });
    }
    return await execute(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function loadCurrentValuationEngine(directory: string) {
  const [model, adapter] = await Promise.all([
    import(pathToFileURL(resolve(directory, "lib/finance.ts")).href) as Promise<typeof import("../src/lib/finance.ts")>,
    import(pathToFileURL(resolve(directory, "data/live-valuation-inputs.ts")).href) as Promise<typeof import("../src/data/live-valuation-inputs.ts")>,
  ]);
  if (!model.evaluateValuationSnapshot || !adapter.resolveLiveValuationInput) {
    throw new Error("The frozen checkout lacks the product valuation boundary.");
  }
  return { ...model, ...adapter };
}
