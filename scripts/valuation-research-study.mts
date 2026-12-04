import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { basename, join, resolve } from "node:path";
import { frozenManifest, installMaintainedSources, researchPackage, unpackStudySource } from "./valuation-research-package.mts";

export function prepareFrozenStudy(directory: string, packageDir: string, manifestSha256: string) {
  unpackStudySource(packageDir, manifestSha256, directory);
  installMaintainedSources(directory);
  // A running custody check must see a concurrently updated reservation history.
  const research = resolve(import.meta.dirname, "../research/valuation");
  for (const entry of readdirSync(research, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const target = join(directory, "research", "valuation", entry.name);
    rmSync(target, { force: true });
    symlinkSync(join(research, entry.name), target);
  }
}

const directoryOptions = ["market", "capture-funds", "capture-earnings", "capture-market", "collect"];
const options = Object.fromEntries(directoryOptions.map(name => [name, { type: "string" as const }]));

export function resolveStudyPaths(args: string[]) {
  const result = [...args];
  const { tokens } = parseArgs({ args, options, tokens: true, strict: false, allowPositionals: true });
  for (const token of tokens) {
    if (token.kind !== "option" || !directoryOptions.includes(token.name) || !token.value) continue;
    // Let the original strict parser reject ambiguous option-like values.
    if (!token.inlineValue && token.value.startsWith("-")) continue;
    if (token.inlineValue) result[token.index] = `${token.rawName}=${resolve(token.value)}`;
    else result[token.index + 1] = resolve(token.value);
  }
  return result;
}

/** Keep command-line paths relative to the caller, including outputs outside the checkout. */
export function runFrozenStudy(script: string, args: string[]) {
  const directory = mkdtempSync(join(tmpdir(), "amber-company-study-"));
  try {
    prepareFrozenStudy(directory, researchPackage(), frozenManifest);
    const env = { ...process.env };
    for (const key of ["AMBER_RESEARCH_AUTHORITATIVE_STORE", "AMBER_RESEARCH_ARCHIVE_CACHE"]) {
      if (env[key]) env[key] = resolve(env[key]);
    }
    if (env.VALUATION_PYTHON?.includes("/")) env.VALUATION_PYTHON = resolve(env.VALUATION_PYTHON);
    const result = spawnSync(process.execPath,
      ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(directory, "scripts", basename(script)), ...resolveStudyPaths(args)],
      { stdio: "inherit", env, cwd: directory });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [directory] = process.argv.slice(2);
  assert.ok(directory && process.argv.length === 3, "Expected an empty destination for the study checkout.");
  prepareFrozenStudy(resolve(directory), researchPackage(), frozenManifest);
}
