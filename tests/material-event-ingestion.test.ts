import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fetch8KSubmissions } from "../scripts/ingest-8k.ts";
import { tempDir } from "./helpers/temp-dir.ts";

test("8-K ingestion retries a transient SEC response with a per-request deadline", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    assert.ok(options.signal instanceof AbortSignal);
    return ++requests === 1
      ? new Response(null, { status: 503 })
      : Response.json({ filings: { recent: { form: [] } } });
  });
  const waits: number[] = [];
  const response = await fetch8KSubmissions("0000000001", async (ms) => { waits.push(ms); });
  assert.deepEqual(response.filings?.recent?.form, []);
  assert.equal(requests, 2);
  assert.deepEqual(waits, [500]);
});

test("8-K retries are bounded and permanent errors fail immediately", async (t) => {
  for (const status of [429, 503, 403]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
    const waits: number[] = [];
    await assert.rejects(fetch8KSubmissions("0000000001", async ms => { waits.push(ms); }), new RegExp(`HTTP ${status}`));
    assert.deepEqual(waits, status === 403 ? [] : [500, 1000]);
    assert.equal(fetch.mock.callCount(), waits.length + 1);
    fetch.mock.restore();
  }
});

test("8-K job exits unsuccessfully when it cannot scan any company", async (t) => {
  const directory = tempDir(t, "amber-8k-");
  const files = join(directory, "src/data/generated");
  await mkdir(files, { recursive: true });
  await writeFile(join(files, "companies.json"), JSON.stringify([{ ticker: "ABC", cik: "1", name: "Example" }]));

  const fixture = `globalThis.fetch = async () => new Response(null, { status: 403 });`;
  const script = new URL("../scripts/ingest-8k.ts", import.meta.url);
  const result = spawnSync(process.execPath, [
    "--experimental-strip-types", "--import", `data:text/javascript,${encodeURIComponent(fixture)}`, script.pathname,
  ], { cwd: directory, env: { ...process.env, DATABASE_URL: "", MAX_8K_TICKERS: "1" }, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Scanned 0 tickers.*1 scan failures/);
});
