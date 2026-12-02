import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { exchangeDate } from "../src/lib/market-price.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { publicPreparationWindow } from "./valuation-research-public-shadow-preparation.ts";
import { packHostedPublicPreparation } from "./valuation-research-public-hosted-bundle.ts";
import { loadPublicShadowRegistration } from "./valuation-research-public-shadow-registration.ts";

const { positionals: [command, folder, ...extra], values } = parseArgs({
  allowPositionals: true, options: { quarter: { type: "string" }, basis: { type: "string" } },
});
assert.ok(!extra.length && ((command === "plan" || command === "verify") && !folder ||
  (command === "collect" || command === "publish") && folder),
"Use plan, verify, collect ARCHIVE, or publish ARCHIVE, optionally with --quarter YYYYqN.");
const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const first = loadPublicShadowRegistration(calendar);
const quarter = values.quarter ?? first.quarter;
const recurring = quarter !== first.quarter;
assert.ok(quarter >= first.quarter, "The public schedule starts with the registered December 2026 cohort.");
const { decision, entry } = recurring ? prospectiveQuarter(calendar, quarter) : first;
const now = Date.now();
const eligible = exchangeDate(now) === decision.date && now < Date.parse(decision.closeAt);
const scheduledBasis = now >= Date.parse(decision.closeAt) - publicPreparationWindow ? "regular" : "early-backup";
assert.ok(values.basis === undefined || values.basis === "regular" || values.basis === "early-backup", "Invalid preparation basis.");
const basis = values.basis ?? scheduledBasis;
if (command === "collect" && basis === "regular") {
  assert.equal(scheduledBasis, "regular", "Regular collection starts within four hours of the decision close.");
}

if (command === "plan") {
  console.log(JSON.stringify({ quarter, decision, entry, eligible, basis }));
} else if (command === "collect") {
  assert.ok(eligible, "Hosted preparation runs only on the registered decision date before the close.");
  const archive = resolve(folder);
  if (recurring) {
    const { registerHostedPublicQuarter, collectHostedQuarterlyPreparation } =
      await import("./valuation-research-public-hosted-quarterly-prepare.ts");
    await registerHostedPublicQuarter(quarter, archive);
    const { fundRosterReceiptSha256 } = await collectHostedQuarterlyPreparation(quarter, archive, basis);
    console.log(JSON.stringify({ status: "prepared", quarter, fundRosterReceiptSha256 }));
  } else {
    const { collectHostedPublicPreparation } = await import("./valuation-research-public-hosted-prepare.ts");
    await collectHostedPublicPreparation(archive, basis);
  }
} else {
  const { hostedPublicPreparationDigest, saveHostedPublicPreparation,
    verifyHostedPublicPreparationAccess } = await import("./valuation-research-public-preparation-store.ts");
  try {
    if (command === "verify") {
      await verifyHostedPublicPreparationAccess();
      const storedSha256 = await hostedPublicPreparationDigest(quarter, basis);
      console.log(JSON.stringify({ status: "ready", quarter, decision, entry, storedSha256 }));
    } else {
      assert.ok(now < Date.parse(entry.closeAt), "Hosted preparation must be published before the scheduled entry.");
      const bytes = packHostedPublicPreparation(quarter, resolve(folder), basis);
      const receipt = await saveHostedPublicPreparation(quarter, bytes, basis);
      console.log(JSON.stringify({ ...receipt, quarter, bytes: bytes.length }));
    }
  } catch (error) {
    // PostgreSQL error details can include row contents. Emit only a safe status.
    const sqlstate = (error as { code?: unknown })?.code;
    if (typeof sqlstate === "string" && /^[0-9A-Z]{5}$/.test(sqlstate)) {
      throw new Error(`Private hosted preparation ${command} failed (SQLSTATE ${sqlstate}).`);
    }
    throw new Error(error instanceof Error ? error.message : "Private hosted preparation failed.");
  }
}
