import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import { withFrozenEngine, type EngineBundle, type EngineManifest } from "./valuation-research-engine-archive.ts";
import { encode, sha256 } from "./valuation-research-hash.ts";

const entry = "scripts/valuation-research-checkpoint.ts";
const maxBytes = 16 * 1024 * 1024;
const maxFiles = 200;
const builtins = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));
type Envelope = { schemaVersion: 1; entry: string; runtime: string; builtins: string[]; externalDependencies: [];
  captureParser: string; files: EngineManifest; archiveSha256: string; archive: string };

function inside(root: string, file: string) {
  const name = relative(root, file);
  assert.ok(name && !isAbsolute(name) && name !== ".." && !name.startsWith("../"), "Frozen scorer source escapes its repository.");
  return name;
}

/** Freeze every runtime source import. Native Node modules are pinned by the exact runtime; other packages must be bundled explicitly. */
export function captureProductCheckpointScorer(repoRoot = process.cwd()) {
  const root = realpathSync(repoRoot), sources = new Map<string, Buffer>(), native = new Set<string>();
  function visit(file: string) {
    const actual = realpathSync(file), name = inside(root, actual);
    if (sources.has(name)) return;
    const bytes = readFileSync(actual);
    assert.ok(bytes.length <= maxBytes && sources.size < maxFiles, "Frozen scorer source limit exceeded.");
    sources.set(name, bytes);
    assert.ok(/\.tsx?$/.test(name), "Frozen scorer imports must be TypeScript source files.");
    const source = ts.createSourceFile(name, bytes.toString("utf8"), ts.ScriptTarget.Latest, true);
    function imported(specifier: string) {
      if (specifier.startsWith("node:")) {
        assert.ok(builtins.has(specifier.slice(5)) && specifier !== "node:module",
          `Unknown or dynamic-loading Node builtin: ${specifier}.`);
        native.add(specifier);
      } else {
        assert.ok(specifier.startsWith("."), `Frozen scorer requires an unbundled external dependency: ${specifier}.`);
        visit(resolve(dirname(actual), specifier));
      }
    }
    function walk(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const onlyTypes = clause?.isTypeOnly || (clause && !clause.name && clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every((element) => element.isTypeOnly));
        if (!onlyTypes) {
          assert.ok(ts.isStringLiteral(node.moduleSpecifier));
          imported(node.moduleSpecifier.text);
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
        const onlyTypes = node.exportClause && ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.every((element) => element.isTypeOnly);
        if (!onlyTypes) { assert.ok(ts.isStringLiteral(node.moduleSpecifier)); imported(node.moduleSpecifier.text); }
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          ts.isIdentifier(node.expression) && ["require", "eval", "Function"].includes(node.expression.text) ||
          ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "getBuiltinModule")) {
        throw new Error("Dynamic scorer dependencies must be frozen explicitly.");
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
        throw new Error("Dynamic scorer dependencies must be frozen explicitly.");
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
  }
  visit(resolve(root, entry));
  const files = [...sources].sort(([a], [b]) => a.localeCompare(b));
  const archive = gzipSync(encode({ schemaVersion: 1,
    files: Object.fromEntries(files.map(([name, bytes]) => [name, bytes.toString("base64")])) }), { level: 9 });
  const envelope: Envelope = { schemaVersion: 1, entry, runtime: process.version, builtins: [...native].sort(), externalDependencies: [],
    captureParser: ts.version, files: Object.fromEntries(files.map(([name, bytes]) => [name, sha256(bytes)])), archiveSha256: sha256(archive),
    archive: archive.toString("base64") };
  const bytes = Buffer.from(encode(envelope));
  assert.ok(bytes.length <= maxBytes, "Frozen scorer bundle exceeds its size limit.");
  return { bytes, sha256: sha256(bytes) };
}

/** Verify and execute a captured scorer without consulting current project code. */
export async function withFrozenProductCheckpointScorer<T>(bytes: Buffer,
  execute: (scorer: typeof import("./valuation-research-checkpoint.ts")) => Promise<T>): Promise<T> {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxBytes, "Invalid frozen scorer bundle size.");
  const value = JSON.parse(bytes.toString("utf8")) as Envelope;
  assert.ok(bytes.equals(Buffer.from(encode(value))) && value.schemaVersion === 1 && value.entry === entry &&
    value.runtime === process.version && Array.isArray(value.builtins) && Array.isArray(value.externalDependencies) &&
    value.externalDependencies.length === 0 && typeof value.captureParser === "string" && value.captureParser.length > 0 &&
    value.files && typeof value.files === "object" &&
    Object.keys(value.files).length <= maxFiles && Object.hasOwn(value.files, entry), "Invalid frozen scorer manifest or Node runtime.");
  assert.ok(value.builtins.every((name) => typeof name === "string" && name.startsWith("node:") && builtins.has(name.slice(5))) &&
    new Set(value.builtins).size === value.builtins.length && value.builtins.every((name, i) => i === 0 || value.builtins[i - 1] < name));
  assert.match(value.archiveSha256, /^[a-f0-9]{64}$/);
  const archive = Buffer.from(value.archive, "base64");
  assert.equal(archive.toString("base64"), value.archive);
  assert.equal(sha256(archive), value.archiveSha256, "Frozen scorer archive digest changed.");
  for (const hash of Object.values(value.files)) assert.match(hash, /^[a-f0-9]{64}$/);
  const artifact: EngineBundle = { bytes: archive, files: value.files };
  return withFrozenEngine(artifact, async (directory) => {
    const closure = JSON.parse(captureProductCheckpointScorer(directory).bytes.toString("utf8")) as Envelope;
    assert.deepEqual(closure.files, value.files, "Frozen scorer dependency graph changed.");
    assert.deepEqual(closure.builtins, value.builtins, "Frozen scorer builtin graph changed.");
    const scorer = await import(pathToFileURL(resolve(directory, entry)).href) as typeof import("./valuation-research-checkpoint.ts");
    assert.equal(typeof scorer.scoreProspectiveCheckpoint, "function", "Frozen checkpoint scorer is unavailable.");
    return execute(scorer);
  });
}
