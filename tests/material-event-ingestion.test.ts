import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fetch8KSubmissions, ingest8K } from "../scripts/ingest-8k.ts";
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

  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  await assert.rejects(
    ingest8K({ cwd: directory, databaseUrl: "", maxTickers: 1, delayMs: 0 }),
    /8-K ingestion did not complete successfully/,
  );
});
