import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { frozenManifest, installMaintainedSources, researchPackage, withResearchCheckout } from "./valuation-research-package.mts";

const { values } = parseArgs({ options: {
  package: { type: "string" }, "manifest-sha256": { type: "string", default: frozenManifest },
  "archive-inventory": { type: "boolean" }, "export-cache": { type: "string" }, "export-forecast-cache": { type: "string" },
} });
const fullCache = values["export-cache"], forecastCache = values["export-forecast-cache"];
for (const path of [values.package, fullCache, forecastCache]) {
  assert.notEqual(path, "", "Expected a directory path.");
}
assert.ok([values["archive-inventory"], fullCache, forecastCache].filter(Boolean).length <= 1,
  "Select one archive operation.");

withResearchCheckout(researchPackage(values.package), values["manifest-sha256"],
  ({ directory, runScript }) => {
    const verifier = "valuation-research-verify-models.ts";
    if (values["archive-inventory"]) {
      runScript(verifier, ["--archive-inventory"]);
      return;
    }
    if (!fullCache && !forecastCache) {
      // Keep the frozen verifier and reference results, and test the implementations that ship today.
      installMaintainedSources(directory);
      runScript(verifier, []);
      return;
    }

    // Keep the frozen exporter's failure cleanup inside a private directory on the destination filesystem.
    const destination = resolve((fullCache ?? forecastCache)!);
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    const scratch = mkdtempSync(join(destination, ".amber-export-"));
    const staging = join(scratch, "cache");
    try {
      runScript(verifier, [fullCache ? "--export-cache" : "--export-forecast-cache", staging]);
      const names = [...readdirSync(staging).filter(name => name !== "manifest.json"), "manifest.json"];
      function verifyExisting(name: string) {
        assert.ok(readFileSync(join(staging, name)).equals(readFileSync(join(destination, name))),
          `Conflicting cache file: ${name}`);
      }
      for (const name of names) {
        if (existsSync(join(destination, name))) verifyExisting(name);
      }
      // Link complete objects atomically, then the manifest. Interrupted exports can safely resume.
      for (const name of names) {
        try {
          linkSync(join(staging, name), join(destination, name));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          verifyExisting(name);
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
