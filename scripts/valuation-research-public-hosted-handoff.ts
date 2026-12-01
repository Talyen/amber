import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { packHostedPublicPreparation } from "./valuation-research-public-hosted-bundle.ts";
import { loadPublicShadowRegistration } from "./valuation-research-public-shadow-registration.ts";

const [command, folder] = process.argv.slice(2);
assert.ok(command === "plan" || command === "verify" || (command === "collect" || command === "publish") && folder,
  "Use plan, verify, collect ARCHIVE, or publish ARCHIVE.");
const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const { quarter, decision, entry } = loadPublicShadowRegistration(calendar);
const now = Date.now();
const eligible = exchangeDate(now) === decision.date && now < Date.parse(decision.closeAt);

if (command === "plan") {
  console.log(JSON.stringify({ quarter, decision, entry, eligible }));
} else if (command === "collect") {
  assert.ok(eligible, "Hosted preparation runs only on the registered decision date before the close.");
  const { collectHostedPublicPreparation } = await import("./valuation-research-public-hosted-prepare.ts");
  await collectHostedPublicPreparation(resolve(folder));
} else {
  const { hostedPublicPreparationDigest, saveHostedPublicPreparation,
    verifyHostedPublicPreparationAccess } = await import("./valuation-research-public-preparation-store.ts");
  try {
    if (command === "verify") {
      await verifyHostedPublicPreparationAccess();
      const storedSha256 = await hostedPublicPreparationDigest(quarter);
      console.log(JSON.stringify({ status: "ready", quarter, decision, entry, storedSha256 }));
    } else {
      assert.ok(now < Date.parse(entry.closeAt), "Hosted preparation must be published before the scheduled entry.");
      const bytes = packHostedPublicPreparation(quarter, resolve(folder));
      const receipt = await saveHostedPublicPreparation(quarter, bytes);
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
