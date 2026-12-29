import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { builtinModules } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import {
  isCallExpression,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isNamedExports,
  isNamedImports,
  isNewExpression,
  isPropertyAccessExpression,
  isStringLiteral,
  SyntaxKind,
  type Node,
} from "typescript/ast";
import { withTsSourceParser } from "./ts-source-parse.ts";
import { withFrozenEngine, type EngineBundle, type EngineManifest } from "./valuation-research-engine-archive.ts";
import { encode, sha256 } from "./valuation-research-hash.ts";

const entry = "scripts/valuation-research-checkpoint.ts";
const clockEntry = "scripts/valuation-research-prospective-clock.ts";
const maxBytes = 16 * 1024 * 1024;
const maxFiles = 200;
const builtins = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));
type Envelope = { schemaVersion: 1; entry: string; clockEntry: string; sourceCommit: string; runtime: string; builtins: string[]; externalDependencies: [];
  captureParser: string; files: EngineManifest; archiveSha256: string; archive: string };

function inside(root: string, file: string) {
  const name = relative(root, file);
  assert.ok(name && !isAbsolute(name) && name !== ".." && !name.startsWith("../"), "Frozen scorer source escapes its repository.");
  return name;
}

function git(root: string, args: string[]) {
  return execFileSync("git", ["--no-replace-objects", "-C", root, ...args], { maxBuffer: maxBytes, stdio: ["ignore", "pipe", "pipe"] });
}

/** Check every executable source against an independently trusted Git history, without checking out files. */
export function verifyProductCheckpointScorerSource(repoRoot: string, commit: string, files: EngineManifest,
  trustedRef: string | null = "refs/remotes/origin/main") {
  assert.match(commit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/, "Invalid scorer source commit.");
  const root = realpathSync(repoRoot);
  const resolved = git(root, ["rev-parse", "--verify", `${commit}^{commit}`]).toString("utf8").trim();
  assert.equal(resolved, commit, "Scorer source is not an exact Git commit.");
  if (trustedRef !== null) {
    assert.ok(trustedRef === "HEAD" || /^refs\/[a-zA-Z0-9_./-]+$/.test(trustedRef) && !trustedRef.includes(".."),
      "Invalid trusted Git ref.");
    try { git(root, ["merge-base", "--is-ancestor", commit, trustedRef]); }
    catch { throw new Error("Scorer source commit is not reachable from trusted Git history."); }
  }
  for (const [file, hash] of Object.entries(files)) {
    assert.ok(/^[a-zA-Z0-9_./-]+$/.test(file) && file.split("/").every((part) => part !== "." && part !== ".." && part),
      "Invalid frozen scorer source path.");
    assert.match(hash, /^[a-f0-9]{64}$/);
    const blob = git(root, ["cat-file", "blob", `${commit}:${file}`]);
    assert.equal(sha256(blob), hash, `Frozen scorer source differs from trusted Git blob: ${file}.`);
  }
}

function scorerGraph(repoRoot: string) {
  const root = realpathSync(repoRoot), sources = new Map<string, Buffer>(), native = new Set<string>();
  withTsSourceParser((parse) => {
    function visit(file: string) {
      const actual = realpathSync(file), name = inside(root, actual);
      if (sources.has(name)) return;
      const bytes = readFileSync(actual);
      assert.ok(bytes.length <= maxBytes && sources.size < maxFiles, "Frozen scorer source limit exceeded.");
      sources.set(name, bytes);
      assert.ok(/\.tsx?$/.test(name), "Frozen scorer imports must be TypeScript source files.");
      const source = parse(name, bytes.toString("utf8"));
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
      function walk(node: Node) {
        if (isImportDeclaration(node)) {
          const clause = node.importClause;
          const onlyTypes = clause?.phaseModifier === SyntaxKind.TypeKeyword || (clause && !clause.name && clause.namedBindings &&
            isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every((element) => element.isTypeOnly));
          if (!onlyTypes) {
            assert.ok(isStringLiteral(node.moduleSpecifier));
            imported(node.moduleSpecifier.text);
          }
        } else if (isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
          const onlyTypes = node.exportClause && isNamedExports(node.exportClause) &&
            node.exportClause.elements.every((element) => element.isTypeOnly);
          if (!onlyTypes) { assert.ok(isStringLiteral(node.moduleSpecifier)); imported(node.moduleSpecifier.text); }
        } else if (isCallExpression(node) && (node.expression.kind === SyntaxKind.ImportKeyword ||
            isIdentifier(node.expression) && ["require", "eval", "Function"].includes(node.expression.text) ||
            isPropertyAccessExpression(node.expression) && node.expression.name.text === "getBuiltinModule")) {
          throw new Error("Dynamic scorer dependencies must be frozen explicitly.");
        }
        if (isNewExpression(node) && isIdentifier(node.expression) && node.expression.text === "Function") {
          throw new Error("Dynamic scorer dependencies must be frozen explicitly.");
        }
        node.forEachChild(walk);
      }
      walk(source);
    }
    visit(resolve(root, entry));
    visit(resolve(root, clockEntry));
  });
  return { files: [...sources].sort(([a], [b]) => a.localeCompare(b)), native: [...native].sort() };
}

/** Freeze the runtime graph only when its sources exactly match the checked-out commit. */
export function captureProductCheckpointScorer(repoRoot = process.cwd()) {
  const root = realpathSync(repoRoot);
  const { files, native } = scorerGraph(root);
  const sourceCommit = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).toString("utf8").trim();
  const manifest = Object.fromEntries(files.map(([name, bytes]) => [name, sha256(bytes)]));
  verifyProductCheckpointScorerSource(root, sourceCommit, manifest, null);
  const archive = gzipSync(encode({ schemaVersion: 1,
    files: Object.fromEntries(files.map(([name, bytes]) => [name, bytes.toString("base64")])) }), { level: 9 });
  const envelope: Envelope = { schemaVersion: 1, entry, clockEntry, sourceCommit, runtime: process.version, builtins: native, externalDependencies: [],
    captureParser: ts.version, files: manifest, archiveSha256: sha256(archive),
    archive: archive.toString("base64") };
  const bytes = Buffer.from(encode(envelope));
  assert.ok(bytes.length <= maxBytes, "Frozen scorer bundle exceeds its size limit.");
  return { bytes, sha256: sha256(bytes) };
}

/** Verify and execute a captured scorer without consulting current project code. */
export async function withFrozenProductCheckpointScorer<T>(bytes: Buffer,
  execute: (scorer: typeof import("./valuation-research-checkpoint.ts"),
    clock: typeof import("./valuation-research-prospective-clock.ts")) => Promise<T>,
  options: { repoRoot?: string; trustedRef?: string } = {}): Promise<T> {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxBytes, "Invalid frozen scorer bundle size.");
  const value = JSON.parse(bytes.toString("utf8")) as Envelope;
  assert.ok(bytes.equals(Buffer.from(encode(value))) && value.schemaVersion === 1 && value.entry === entry && value.clockEntry === clockEntry &&
    value.runtime === process.version && Array.isArray(value.builtins) && Array.isArray(value.externalDependencies) &&
    value.externalDependencies.length === 0 && typeof value.captureParser === "string" && value.captureParser.length > 0 &&
    value.files && typeof value.files === "object" &&
    Object.keys(value.files).length <= maxFiles && Object.hasOwn(value.files, entry) && Object.hasOwn(value.files, clockEntry), "Invalid frozen scorer manifest or Node runtime.");
  assert.ok(value.builtins.every((name) => typeof name === "string" && name.startsWith("node:") && builtins.has(name.slice(5))) &&
    new Set(value.builtins).size === value.builtins.length && value.builtins.every((name, i) => i === 0 || value.builtins[i - 1] < name));
  assert.match(value.archiveSha256, /^[a-f0-9]{64}$/);
  const archive = Buffer.from(value.archive, "base64");
  assert.equal(archive.toString("base64"), value.archive);
  assert.equal(sha256(archive), value.archiveSha256, "Frozen scorer archive digest changed.");
  for (const hash of Object.values(value.files)) assert.match(hash, /^[a-f0-9]{64}$/);
  verifyProductCheckpointScorerSource(options.repoRoot ?? process.cwd(), value.sourceCommit, value.files,
    options.trustedRef ?? "refs/remotes/origin/main");
  const artifact: EngineBundle = { bytes: archive, files: value.files };
  return withFrozenEngine(artifact, async (directory) => {
    const closure = scorerGraph(directory);
    assert.deepEqual(Object.fromEntries(closure.files.map(([name, content]) => [name, sha256(content)])), value.files,
      "Frozen scorer dependency graph changed.");
    assert.deepEqual(closure.native, value.builtins, "Frozen scorer builtin graph changed.");
    const scorer = await import(pathToFileURL(resolve(directory, entry)).href) as typeof import("./valuation-research-checkpoint.ts");
    assert.equal(typeof scorer.scoreProspectiveCheckpoint, "function", "Frozen checkpoint scorer is unavailable.");
    const clock = await import(pathToFileURL(resolve(directory, clockEntry)).href) as typeof import("./valuation-research-prospective-clock.ts");
    assert.equal(typeof clock.readProspectiveCalendar, "function", "Frozen exchange calendar reader is unavailable.");
    assert.equal(typeof clock.prospectiveQuarter, "function", "Frozen quarter clock is unavailable.");
    return execute(scorer, clock);
  });
}
