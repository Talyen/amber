import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { MCP_SERVER_VERSION, MCP_TOOLS } from "../src/lib/mcp-metadata.ts";
import { SITE_URL } from "../src/lib/site.ts";

const REPO_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");

function readRepoFile(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

function collectFiles(relativeDir: string, suffix: string): string[] {
  const fullDir = join(REPO_ROOT, relativeDir);
  const results: string[] = [];
  for (const entry of readdirSync(fullDir)) {
    const fullPath = join(fullDir, entry);
    const relPath = join(relativeDir, entry);
    if (statSync(fullPath).isDirectory()) {
      results.push(...collectFiles(relPath, suffix));
    } else if (entry.endsWith(suffix)) {
      results.push(relPath);
    }
  }
  return results;
}

test("MCP manifests, distribution docs, and skill stay in sync with mcp-metadata.ts", () => {
  const expectedEndpoint = `${SITE_URL}/api/mcp`;
  const serverManifest = JSON.parse(readRepoFile("server.json")) as {
    version: string;
    remotes: Array<{ url: string }>;
  };
  const mcpConfig = JSON.parse(readRepoFile(".mcp.json")) as {
    mcpServers: Record<string, { url: string }>;
  };
  const pluginManifest = JSON.parse(readRepoFile(".claude-plugin/plugin.json")) as {
    version: string;
  };
  const marketplaceManifest = JSON.parse(readRepoFile(".claude-plugin/marketplace.json")) as {
    plugins: Array<{ name: string; version: string }>;
  };
  const skillDoc = readRepoFile("skills/amber-finance/SKILL.md");
  const distributionDoc = readRepoFile("docs/MCP_DISTRIBUTION.md");

  assert.equal(serverManifest.version, MCP_SERVER_VERSION);
  assert.equal(pluginManifest.version, MCP_SERVER_VERSION);
  const pluginEntry = marketplaceManifest.plugins.find((p) => p.name === "amber-finance");
  assert.ok(pluginEntry, "amber-finance entry missing from .claude-plugin/marketplace.json");
  assert.equal(pluginEntry.version, MCP_SERVER_VERSION);

  assert.equal(serverManifest.remotes[0]?.url, expectedEndpoint);
  assert.equal(mcpConfig.mcpServers["amber-finance"]?.url, expectedEndpoint);
  assert.ok(distributionDoc.includes(expectedEndpoint));
  assert.ok(skillDoc.includes(expectedEndpoint));

  for (const tool of MCP_TOOLS) {
    assert.ok(
      skillDoc.includes(`\`${tool.name}\``),
      `MCP tool ${tool.name} is missing from skills/amber-finance/SKILL.md`
    );
    assert.ok(
      distributionDoc.includes(`\`${tool.name}\``),
      `MCP tool ${tool.name} is missing from docs/MCP_DISTRIBUTION.md`
    );
  }
});

test("pnpm scripts documented in AGENTS.md, README.md, and docs/ exist in package.json", () => {
  const pkg = JSON.parse(readRepoFile("package.json")) as { scripts: Record<string, string> };
  const scripts = new Set(Object.keys(pkg.scripts));
  const builtins = new Set(["install", "exec", "run", "test", "start"]);

  const docFiles = [
    "AGENTS.md",
    "README.md",
    ...readdirSync(join(REPO_ROOT, "docs"))
      .filter((file) => file.endsWith(".md"))
      .map((file) => join("docs", file)),
  ];

  const missing: string[] = [];
  for (const doc of docFiles) {
    const text = readRepoFile(doc);
    for (const match of text.matchAll(/`pnpm\s+([a-z0-9:_-]+)/g)) {
      const cmd = match[1];
      if (!scripts.has(cmd) && !builtins.has(cmd)) {
        missing.push(`${doc}: pnpm ${cmd}`);
      }
    }
  }
  assert.deepEqual(missing, [], `Documented pnpm scripts missing from package.json:\n${missing.join("\n")}`);
});

test("relative markdown links in core documentation resolve to existing paths", () => {
  const docFiles = [
    "AGENTS.md",
    "README.md",
    "skills/amber-finance/SKILL.md",
    "clients/python/README.md",
    "examples/README.md",
    "research/valuation/README.md",
    ...readdirSync(join(REPO_ROOT, "docs"))
      .filter((file) => file.endsWith(".md"))
      .map((file) => join("docs", file)),
  ];

  const broken: string[] = [];
  for (const doc of docFiles) {
    const text = readRepoFile(doc);
    for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1].split("#")[0].trim();
      if (!target || /^(https?:|mailto:)/.test(target)) continue;
      const resolved = resolve(dirname(join(REPO_ROOT, doc)), target);
      if (!existsSync(resolved)) {
        broken.push(`${doc} -> ${match[1]}`);
      }
    }
  }
  assert.deepEqual(broken, [], `Broken relative links in documentation:\n${broken.join("\n")}`);
});

test("valuation lookup and publication modules stay independent of Neon and Postgres", () => {
  const valuationFiles = [
    "src/lib/official-valuation.ts",
    "src/lib/official-valuation-reader.ts",
    "src/lib/valuation-snapshot.ts",
    ...collectFiles("src/lib/operating-valuation", ".ts"),
    ...collectFiles("src/lib/bank-valuation", ".ts"),
  ];

  const dbImportPattern = /(?:from\s+["']|import\s*\(\s*["'])(?:@neondatabase\/|pg\b|@\/db\b|\.\.?\/.*\/db\b)/;
  const violations: string[] = [];
  for (const file of valuationFiles) {
    const source = readRepoFile(file);
    if (dbImportPattern.test(source)) violations.push(file);
  }
  assert.deepEqual(
    violations,
    [],
    `Valuation modules must run without Neon/Postgres, found DB imports in: ${violations.join(", ")}`
  );
});
