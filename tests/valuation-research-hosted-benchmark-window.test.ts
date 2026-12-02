import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { completedBenchmarkMonths } from "../scripts/valuation-research-benchmark-archive.ts";
import { reconstructBenchmarkWindows, type BenchmarkInputs } from "../scripts/valuation-research-benchmark-track.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { packageHostedBenchmarkWindow, requiredHostedBenchmarkMonths } from "../scripts/valuation-research-hosted-benchmark-window.ts";
import { syncMarketBackups } from "../scripts/valuation-research-market-backup.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";

const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const now = Date.parse("2027-02-02T16:00:00Z");
const windows = completedBenchmarkMonths(calendar, "2026-12", now);
const from = "2026-12-29";
const through = "2027-01-04";

function makeHostedFixture(root: string, disagree = false) {
  const input = join(root, "input");
  for (const window of windows) {
    const folder = join(input, "prospective-benchmark-monthly", window.month);
    mkdirSync(folder, { recursive: true });
    const save = (name: string, body: unknown) => {
      const bytes = Buffer.from(encode(body));
      writeFileSync(join(folder, name), bytes);
      return { name, sha256: sha256(bytes) };
    };
    const sources = Array.from({ length: 8 }, (_, index) =>
      save(`source-${index}.json`, { month: window.month, index }));
    const dates = calendar.sessionsBetween(window.from, window.through).map(({ date }) => date);
    const benchmarkInputs = ["IJR", "MDY", "SPY"].map((id, index) => {
      const document: BenchmarkInputs = {
        schemaVersion: 1, id, currency: "USD", closeBasis: "nominal-regular-session-close", cashBasis: "post-split-share",
        closeSource: "synthetic nominal closes", actionSource: "synthetic sponsor distributions",
        closeSourceSha256s: [sources[index].sha256], actionSourceSha256s: [sources[index + 3].sha256],
        actionCoverage: { from: window.from, through: window.through },
        closes: dates.map((session) => ({ session,
          close: disagree && window.month === "2027-01" && session === "2026-12-31" ? 101 : 100 })),
        actions: dates.includes("2026-12-31") ? [{ session: "2026-12-31", cashPerShare: 2 }] : [],
      };
      return save(`${id}.json`, document);
    });
    const bounds = { schemaVersion: 1, from: window.from, through: window.through };
    const supportingFiles = [...sources, ...benchmarkInputs];
    const normalization = save("normalization.json", { ...bounds, benchmarkInputs, supportingFiles });
    const lastClose = calendar.session(window.through).closeAt;
    const verification = save("verification.json", { ...bounds, lastClose, sources: supportingFiles,
      normalizationReceiptSha256: normalization.sha256 });
    save("collection.json", { ...bounds, startedAt: lastClose, verifiedAt: lastClose,
      sources, verificationSha256: verification.sha256 });
  }
  const backupDir = join(root, "backups");
  mkdirSync(backupDir);
  const { staged } = syncMarketBackups(input, backupDir);
  const rows = staged.map((backup) => {
    const { selectionSha256 } = JSON.parse(gunzipSync(readFileSync(backup.file)).toString("utf8")) as { selectionSha256: string };
    assert.match(selectionSha256, /^[a-f0-9]{64}$/);
    return { ...backup, selectionSha256, recordedAt: "2027-02-01T17:00:00Z" };
  });
  const options = {
    list: async (_kind: string, month?: string) => rows.filter((row) => row.month === month),
    load: async (_kind: string, month: string, selection: string) => {
      const backup = rows.find((row) => row.month === month && row.selectionSha256 === selection);
      return backup ? { sha256: backup.sha256, bytes: readFileSync(backup.file) } : null;
    },
  };
  return { rows, options };
}

test("hosted benchmark selection includes required months and reuses a later month's opening anchor", () => {
  assert.deepEqual([...requiredHostedBenchmarkMonths(calendar, from, through, now).keys()], ["2026-12", "2027-01"]);
  assert.deepEqual([...requiredHostedBenchmarkMonths(calendar, "2026-12-31", through, now).keys()], ["2027-01"]);
  assert.throws(() => requiredHostedBenchmarkMonths(calendar, from, through, Date.parse("2027-01-12T21:30:00Z")),
    /No completed registered benchmark month covers 2027-01-04/);
});

test("hosted benchmark package restores original evidence and compounds the boundary dividend once", async (t) => {
  t.mock.method(Date, "now", () => now);
  const root = mkdtempSync(join(tmpdir(), "amber-hosted-benchmark-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { rows, options } = makeHostedFixture(root);
  const destination = join(root, "verified");
  const result = await packageHostedBenchmarkWindow(calendar, from, through, destination, now, options);
  assert.deepEqual(result.archives, rows.map(({ month, selectionSha256, sha256 }) => ({ month, selectionSha256, sha256 })));
  assert.equal(sha256(readFileSync(join(destination, "benchmark-package.json"))), result.packageSha256);
  const { benchmarkInputs, supportingFiles } = JSON.parse(readFileSync(join(destination, "benchmark-package.json"), "utf8"));
  const inputs = benchmarkInputs.map(({ name }: { name: string }) =>
    JSON.parse(readFileSync(join(destination, name), "utf8")) as BenchmarkInputs);
  const inputDigests = new Set(benchmarkInputs.map(({ sha256 }: { sha256: string }) => sha256));
  const originalSources = new Set<string>(supportingFiles.map((pin: { name: string; sha256: string }) => {
    assert.equal(sha256(readFileSync(join(destination, pin.name))), pin.sha256);
    return pin.sha256;
  }).filter((digest: string) => !inputDigests.has(digest)));
  const { track, coverage } = reconstructBenchmarkWindows(inputs.filter(({ id }: BenchmarkInputs) => id === "SPY"),
    calendar, from, through, now, originalSources);
  assert.equal(coverage.distributions, 1);
  assert.equal(track.levels.at(-1)?.close, 1.02);
});

test("hosted benchmark packaging gives no result for a missing, future, or conflicting backup", async (t) => {
  t.mock.method(Date, "now", () => now);
  const root = mkdtempSync(join(tmpdir(), "amber-hosted-benchmark-gaps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { rows, options } = makeHostedFixture(root, true);
  const output = join(root, "unverified");
  await assert.rejects(packageHostedBenchmarkWindow(calendar, from, through, output, now,
    { ...options, list: async (_kind, month) => rows.slice(0, 1).filter((row) => row.month === month) }), /missing for 2027-01/);
  await assert.rejects(packageHostedBenchmarkWindow(calendar, from, through, output, now,
    { ...options, list: async (_kind, month) => month === "2027-01"
      ? [{ ...rows[1], recordedAt: "2027-02-03T00:00:00Z" }] : options.list(_kind, month) }), /missing for 2027-01/);
  await assert.rejects(packageHostedBenchmarkWindow(calendar, from, through, output, now, options),
    /Overlapping benchmark windows disagree/);
  assert.equal(existsSync(output), false);
});
