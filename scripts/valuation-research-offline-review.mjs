import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { frozenManifest, withResearchCheckout } from "./valuation-research-package.mts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "manifest-sha256": { type: "string", default: frozenManifest } },
});
assert.equal(positionals.length, 1, "Use pnpm valuation:offline-review <private-package> [--manifest-sha256 <trusted-digest>].");
withResearchCheckout(positionals[0], values["manifest-sha256"], ({ directory, handoff, runScript }) => {
  const python = process.env.VALUATION_PYTHON ?? "python3";
  const dependencies = spawnSync(python, ["-c", "import numpy, lxml, xlrd"], { stdio: "ignore" });
  assert.equal(dependencies.status, 0,
    "Set VALUATION_PYTHON to an interpreter with scripts/valuation-research-replay-requirements.txt installed.");
  const runDir = join(directory, ".valuation-review");
  runScript("valuation-research-company-review-handoff.ts", ["restore", handoff.archiveSha256, handoff.ledgerSha256, runDir]);
  runScript("valuation-research-company-outcome-review.ts", ["--verify-forecasts", "--summary"],
    { AMBER_RESEARCH_AUTHORITATIVE_STORE: join(runDir, "authoritative") });
});
