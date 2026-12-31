import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { FILING_SUPPLEMENTS } from "../src/data/filing-supplements.ts";
import { DISCOVERY_LENSES } from "../src/lib/insights.ts";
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
    title: string;
    description: string;
    repository: { url: string };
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
  assert.ok(
    distributionDoc.includes(`version ${MCP_SERVER_VERSION}`),
    `docs/MCP_DISTRIBUTION.md must reference MCP_SERVER_VERSION (${MCP_SERVER_VERSION})`
  );
  assert.ok(distributionDoc.includes(serverManifest.title));
  assert.ok(distributionDoc.includes(serverManifest.description.replace(/\.$/, "")));
  assert.ok(distributionDoc.includes(serverManifest.repository.url));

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

test("pnpm scripts documented in guides exist in package.json", () => {
  const pkg = JSON.parse(readRepoFile("package.json")) as { scripts: Record<string, string> };
  const scripts = new Set(Object.keys(pkg.scripts));
  const builtins = new Set(["install", "exec", "run", "test", "start"]);

  const docFiles = [
    "AGENTS.md",
    "README.md",
    ...readdirSync(join(REPO_ROOT, "docs"))
      .filter((file) => file.endsWith(".md"))
      .map((file) => join("docs", file)),
    "research/valuation/README.md",
  ];

  const missing: string[] = [];
  for (const doc of docFiles) {
    const text = readRepoFile(doc);
    for (const match of text.matchAll(/(?:`|^\s*|&& )pnpm\s+([a-z0-9:_-]+)/gm)) {
      const cmd = match[1];
      if (!scripts.has(cmd) && !builtins.has(cmd)) {
        missing.push(`${doc}: pnpm ${cmd}`);
      }
    }
  }
  assert.deepEqual(missing, [], `Documented pnpm scripts missing from package.json:\n${missing.join("\n")}`);
});

test("relative markdown links in documentation resolve to existing paths", () => {
  const docFiles = [
    "AGENTS.md",
    "README.md",
    "skills/amber-finance/SKILL.md",
    "clients/python/README.md",
    "examples/README.md",
    ...collectFiles("research", ".md"),
    ...collectFiles("docs", ".md"),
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

test("curated discovery lenses stay in sync across insights, MCP metadata, and skill docs", () => {
  const skillDoc = readRepoFile("skills/amber-finance/SKILL.md");
  const screenTool = MCP_TOOLS.find((t) => t.name === "amber_screen_companies");
  const lensTool = MCP_TOOLS.find((t) => t.name === "amber_get_lenses");
  assert.ok(screenTool && lensTool, "Expected amber_screen_companies and amber_get_lenses in MCP_TOOLS");

  const screenLensDesc = screenTool.inputSchema.properties.lens.description;
  const getLensDesc = lensTool.inputSchema.properties.lens.description;

  for (const lens of DISCOVERY_LENSES) {
    assert.ok(
      skillDoc.includes(`\`${lens.id}\``),
      `Discovery lens ${lens.id} is missing from skills/amber-finance/SKILL.md`
    );
    assert.ok(
      screenLensDesc.includes(lens.id),
      `Discovery lens ${lens.id} is missing from amber_screen_companies description`
    );
    assert.ok(
      getLensDesc.includes(lens.id),
      `Discovery lens ${lens.id} is missing from amber_get_lenses description`
    );
  }
});

test("Node.js and pnpm versions documented in README.md match GitHub Actions workflows", () => {
  const readme = readRepoFile("README.md");
  const match = /Use Node\.js (\d+) and pnpm (\d+), matching CI/.exec(readme);
  assert.ok(match, "README.md must document the Node.js and pnpm major versions matching CI");
  const [, expectedNode, expectedPnpm] = match;

  // Vercel and pnpm/action-setup read these fields, so production, CI and local runs share one toolchain.
  const manifest = JSON.parse(readRepoFile("package.json"));
  assert.equal(manifest.engines?.node, `${expectedNode}.x`);
  assert.match(manifest.packageManager ?? "", new RegExp(`^pnpm@${expectedPnpm}\\.\\d+\\.\\d+$`));

  const workflows = readdirSync(join(REPO_ROOT, ".github/workflows"))
    .filter((file) => file.endsWith(".yml"))
    .sort();

  const mismatches: string[] = [];
  for (const file of workflows) {
    const text = readRepoFile(join(".github/workflows", file));
    for (const nodeMatch of text.matchAll(/node-version:\s*["']?([^"'\s]+)["']?/g)) {
      if (nodeMatch[1] !== expectedNode) {
        mismatches.push(`${file}: node-version=${nodeMatch[1]} (README expects ${expectedNode})`);
      }
    }
    for (const pnpmMatch of text.matchAll(/pnpm\/action-setup[^\n]*\n(?:[ \t]+[^\n]*\n){0,4}?[ \t]+version:\s*["']?([^"'\s]+)["']?/g)) {
      if (pnpmMatch[1] !== expectedPnpm) {
        mismatches.push(`${file}: pnpm version=${pnpmMatch[1]} (README expects ${expectedPnpm})`);
      }
    }
  }

  assert.deepEqual(mismatches, [], `Workflow runtime version mismatches:\n${mismatches.join("\n")}`);
});

test("user-facing src/ code makes no live LLM API calls", () => {
  const srcFiles = [
    ...collectFiles("src", ".ts"),
    ...collectFiles("src", ".tsx"),
  ];
  const llmPattern = /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY)\b|api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com/;
  const violations: string[] = [];

  for (const file of srcFiles) {
    if (llmPattern.test(readRepoFile(file))) violations.push(file);
  }
  assert.deepEqual(
    violations,
    [],
    `User-facing src/ code must not make live LLM API calls: ${violations.join(", ")}`
  );
});

test("pages and routes read published valuations instead of invoking calculation engines", () => {
  const appFiles = [
    ...collectFiles("src/app", ".ts"),
    ...collectFiles("src/app", ".tsx"),
  ];
  const engineImportPattern =
    /(?:from\s+["']|import\s*\(\s*["'])[^"']*(?:operating-valuation\/(?:model|nuanced-operating-model|reit-model|insurer-model|growth-bridge-model)|bank-valuation\/model)/;
  const violations: string[] = [];

  for (const file of appFiles) {
    if (engineImportPattern.test(readRepoFile(file))) violations.push(file);
  }
  assert.deepEqual(
    violations,
    [],
    `App pages and routes must read published valuations rather than invoking engines directly: ${violations.join(", ")}`
  );
});

test("listed-share, split, and filing-supplement registries record valid provenance and dates", () => {
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  const cikPattern = /^\d{10}$/;

  const shares = JSON.parse(readRepoFile("src/data/verified-listed-shares.json")) as Array<{
    ticker: string;
    cik: string;
    ordinaryPerListedShare: number;
    source: string;
    shares?: { asOf: string; availableFrom: string; source: string };
  }>;
  for (const entry of shares) {
    assert.match(entry.cik, cikPattern, `Invalid CIK for ${entry.ticker}`);
    assert.ok(entry.ordinaryPerListedShare > 0, `Non-positive ratio for ${entry.ticker}`);
    assert.match(entry.source, /^https:\/\//, `Missing HTTPS source URL for ${entry.ticker}`);
    if (entry.shares) {
      assert.match(entry.shares.asOf, isoDate, `Invalid shares.asOf for ${entry.ticker}`);
      assert.match(entry.shares.availableFrom, isoDate, `Invalid shares.availableFrom for ${entry.ticker}`);
      assert.match(entry.shares.source, /^https:\/\//, `Missing HTTPS shares.source URL for ${entry.ticker}`);
    }
  }

  const splits = JSON.parse(readRepoFile("src/data/verified-share-splits.json")) as Array<{
    ticker: string;
    issuerId: string;
    effective: string;
    newPerOld: number;
    source: string;
  }>;
  for (const entry of splits) {
    assert.match(entry.issuerId, cikPattern, `Invalid issuerId for split ${entry.ticker}`);
    assert.match(entry.effective, isoDate, `Invalid effective date for split ${entry.ticker}`);
    assert.ok(entry.newPerOld > 0, `Non-positive split factor for ${entry.ticker}`);
    assert.match(entry.source, /^https:\/\//, `Missing HTTPS source URL for split ${entry.ticker}`);
  }

  const supplementSource = readRepoFile("src/data/filing-supplements.ts");
  const lines = supplementSource.split("\n");
  for (const [cik, periods] of Object.entries(FILING_SUPPLEMENTS)) {
    assert.match(cik, cikPattern, `Invalid CIK key in FILING_SUPPLEMENTS: ${cik}`);
    const periodKeys = Object.keys(periods);
    assert.ok(periodKeys.length > 0, `Empty periods in FILING_SUPPLEMENTS for ${cik}`);
    for (const period of periodKeys) {
      assert.match(period, isoDate, `Invalid period date ${period} in FILING_SUPPLEMENTS for ${cik}`);
    }

    const startLine = lines.findIndex((line) => new RegExp(`^\\s+"${cik}":\\s*\\{`).test(line));
    assert.ok(startLine >= 0, `Could not locate CIK ${cik} in src/data/filing-supplements.ts`);
    let hasSourceUrl = false;
    for (let i = startLine - 1; i >= 0 && lines[i].trim().startsWith("//"); i--) {
      if (lines[i].includes("https://")) {
        hasSourceUrl = true;
        break;
      }
    }
    if (!hasSourceUrl) {
      for (let i = startLine + 1; i < lines.length && !/^\s+\},$/.test(lines[i]); i++) {
        if (lines[i].includes("https://")) {
          hasSourceUrl = true;
          break;
        }
      }
    }
    assert.ok(hasSourceUrl, `FILING_SUPPLEMENTS entry for CIK ${cik} must cite an HTTPS filing source`);
  }
});

test("every unit test gated on AMBER_TEST_POSTGRES_URL matches *-postgres.test.ts so CI runs it", () => {
  const testDir = new URL(".", import.meta.url);
  const violations: string[] = [];
  for (const file of readdirSync(testDir)) {
    if (!file.endsWith(".test.ts") || file.endsWith("-postgres.test.ts") || file === "docs-contracts.test.ts") continue;
    const source = readFileSync(new URL(file, testDir), "utf8");
    if (source.includes("skipWithoutPostgres") || source.includes("AMBER_TEST_POSTGRES_URL")) {
      violations.push(file);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Postgres-gated unit tests must be named *-postgres.test.ts so CI runs them: ${violations.join(", ")}`
  );
});
