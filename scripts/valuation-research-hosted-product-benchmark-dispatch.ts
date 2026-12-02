import assert from "node:assert/strict";
import { Client } from "pg";
import { listCapturedQuarters } from "./valuation-research-archive-store.ts";
import { publicBenchmarkClock, type PublicBenchmarkWindow } from "./valuation-research-hosted-public-benchmark-clock.ts";
import { verifyHostedMarketBackupAccess } from "./valuation-research-monthly-backup-store.ts";
import { verifyHostedProductEntryAccess } from "./valuation-research-product-entry-store.ts";
import { productBenchmarkCheckpoint } from "./valuation-research-prospective.ts";

type Options = {
  now?: number;
  windows?: PublicBenchmarkWindow[];
  quarters?: typeof listCapturedQuarters;
  publish?: typeof productBenchmarkCheckpoint;
};

/** Verify permissions only; this does not read source payloads or publish. */
export async function verifyHostedProductBenchmark() {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for product benchmark storage.");
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
  try {
    await client.connect();
    const row = (await client.query<{ can_read: boolean; can_insert: boolean }>(`select
      has_table_privilege(current_user,to_regclass('public.valuation_research_archives'),'SELECT') as can_read,
      has_table_privilege(current_user,to_regclass('public.valuation_research_archives'),'INSERT') as can_insert`)).rows[0];
    assert.ok(row?.can_read && row.can_insert, "Hosted product checkpoint archive read/write access is unavailable.");
  } finally { await client.end(); }
  await Promise.all([verifyHostedProductEntryAccess(), verifyHostedMarketBackupAccess()]);
  return { status: "verified" as const };
}

/** Process at most one captured mature window, rotating to avoid starvation. */
export async function dispatchHostedProductBenchmark(options: Options = {}) {
  const now = options.now ?? Date.now();
  const due = options.windows ?? publicBenchmarkClock(now).windows;
  if (!due.length) return { status: "waiting-for-benchmark-maturity" as const, due: 0 };
  const captured = new Set(await (options.quarters ?? listCapturedQuarters)("entry"));
  const available = due.filter((window) => captured.has(window.quarter));
  if (!available.length) return { status: "waiting-for-product-entry" as const, due: due.length };
  const window = available[Math.floor(now / 86_400_000) % available.length];
  try {
    const result = await (options.publish ?? productBenchmarkCheckpoint)(window.quarter, window.horizon, true);
    return { status: "benchmark-checkpoint-processed" as const, quarter: window.quarter, horizon: window.horizon,
      result: result.status, due: due.length };
  } catch (error) {
    if (error instanceof Error && /^Hosted benchmark archives are missing for \d{4}-\d{2}(, \d{4}-\d{2})*\.$/.test(error.message)) {
      return { status: "waiting-for-benchmark-sources" as const, quarter: window.quarter, horizon: window.horizon, due: due.length };
    }
    throw error;
  }
}

if (import.meta.main) {
  const [command, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && (command === "verify" || command === "tick"), "Use verify or tick.");
  try {
    console.log(JSON.stringify(command === "verify" ? await verifyHostedProductBenchmark() : await dispatchHostedProductBenchmark()));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted product benchmark dispatch failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted product benchmark dispatch failed.");
    process.exitCode = 1;
  }
}
