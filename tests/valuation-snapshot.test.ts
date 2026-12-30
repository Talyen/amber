import assert from "node:assert/strict";
import { test } from "node:test";
import operating from "../src/data/generated/operating-valuation-universe.json" with { type: "json" };
import companies from "../src/data/generated/companies.json" with { type: "json" };
import bank from "../src/data/generated/bank-valuations.json" with { type: "json" };
import { getRefreshedValuationPublication, getRefreshedValuationSnapshot, validateValuationSnapshot } from "../src/lib/valuation-snapshot.ts";
import { officialValuation } from "../src/lib/official-valuation.ts";
import { getRefreshedOperatingCompanyShadowLookup } from "../src/lib/operating-valuation/company-shadow.ts";

const snapshot = { schemaVersion: 1 as const, operating, bank };

test("complete valuation snapshot covers the live universe and retains verified earlier values", () => {
  const verified = validateValuationSnapshot(snapshot);
  const roster = [...verified.operating.valued, ...verified.operating.withheld];
  assert.deepEqual(roster.map(row => row.ticker).sort(), companies.map(row => row.ticker).sort());
  const lookup = getRefreshedOperatingCompanyShadowLookup(verified);
  assert.equal(lookup("TSM", "1046179")?.status, "valued");
  assert.equal(lookup("ANT", "2130357")?.status, "withheld");
  assert.equal(lookup("AAPL", "320193")?.status, "valued");
  assert.equal(lookup("GOOGL", "1652044")?.status, "valued");
  assert.equal(lookup("GOOGL", "1652044")?.formationSession, "2026-12-01");
});

test("rejects a partial or internally inconsistent published snapshot", () => {
  const partial = structuredClone(snapshot);
  partial.operating.valued.length = 1;
  assert.throws(() => validateValuationSnapshot(partial));
  const damaged = structuredClone(snapshot);
  damaged.operating.valued[0].targets[1].currentEquivalentUsdPerShare *= 2;
  assert.throws(() => validateValuationSnapshot(damaged));
});

test("rejects a bank record belonging to a different issuer from its operating-universe ticker", () => {
  const changed = structuredClone(snapshot);
  changed.bank.valuations[0].issuerId = "0000000001";
  assert.throws(() => validateValuationSnapshot(changed));
});

test("rejects bank estimates based on filings unavailable at the valuation cutoff", () => {
  const changed = structuredClone(snapshot);
  changed.bank.valuations[0].filingAcceptedAt = new Date(Date.parse(operating.cutoffUtc) + 1000).toISOString();
  assert.throws(() => validateValuationSnapshot(changed));
});

test("identical hosted bytes reuse the verified snapshot and same-date corrections replace it", async t => {
  const env = process.env as Record<string, string | undefined>;
  const previousEnv = env.NODE_ENV;
  env.NODE_ENV = "production";
  t.after(() => {
    if (previousEnv === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = previousEnv;
  });
  let body = JSON.stringify(snapshot);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    return new Response(body);
  });
  const original = await getRefreshedValuationSnapshot({ forceCheck: true });
  assert.ok(original);
  // Warm in-memory TTL serves cached snapshot without a Data Cache fetch.
  assert.equal(await getRefreshedValuationSnapshot(), original);
  assert.equal(calls, 1);
  // Forced check with identical bytes still reuses the verified object.
  assert.equal(await getRefreshedValuationSnapshot({ forceCheck: true }), original);
  assert.equal(calls, 2);

  const corrected = structuredClone(snapshot);
  corrected.bank.unavailable[0].reason += " Updated filing review.";
  body = JSON.stringify(corrected);
  const refreshed = await getRefreshedValuationSnapshot({ forceCheck: true });
  assert.equal(refreshed?.bank.unavailable[0].reason, corrected.bank.unavailable[0].reason);
});

test("a purge replaces the in-memory snapshot on a server that did not receive it", async t => {
  const env = process.env as Record<string, string | undefined>;
  const previousEnv = env.NODE_ENV;
  env.NODE_ENV = "production";
  t.after(() => {
    if (previousEnv === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = previousEnv;
  });
  let body = JSON.stringify(snapshot);
  let stamp = "before";
  let stampReads = 0;
  let calls = 0;
  const readStamp = async () => { stampReads += 1; return stamp; };
  t.mock.method(globalThis, "fetch", async () => { calls += 1; return new Response(body); });
  await getRefreshedValuationPublication({}, readStamp);
  await getRefreshedValuationPublication({}, readStamp);
  assert.equal(calls, 1);
  assert.equal(stampReads, 2, "every tagged render reads the stamp, including one served from memory");
  const corrected = structuredClone(snapshot);
  corrected.bank.unavailable[0].reason += " Purged.";
  body = JSON.stringify(corrected);
  stamp = "after";
  const [first, second] = await Promise.all([
    getRefreshedValuationPublication({}, readStamp), getRefreshedValuationPublication({}, readStamp),
  ]);
  assert.equal(first?.snapshot.bank.unavailable[0].reason, corrected.bank.unavailable[0].reason);
  assert.equal(second, first);
  assert.equal(calls, 2);
  // Decoupled pages must not read the tagged stamp.
  await getRefreshedValuationPublication({ omitValuationTag: true }, readStamp);
  assert.equal(stampReads, 4);
});

test("matching hosted ETag reuses verified snapshot without reading response body", async t => {
  const env = process.env as Record<string, string | undefined>;
  const previousEnv = env.NODE_ENV;
  env.NODE_ENV = "production";
  t.after(() => {
    if (previousEnv === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = previousEnv;
  });
  const body = JSON.stringify(snapshot);
  let calls = 0;
  let bodyReads = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    const response = new Response(body, { headers: { etag: '"test-etag-v1"' } });
    const origText = response.text.bind(response);
    response.text = () => {
      bodyReads += 1;
      return origText();
    };
    return response;
  });
  const first = await getRefreshedValuationSnapshot({ forceCheck: true });
  assert.ok(first);
  const second = await getRefreshedValuationSnapshot({ forceCheck: true });
  assert.equal(second, first);
  assert.equal(calls, 2);
  assert.equal(bodyReads, 1);
});

test("rejects duplicate, nonfinite and out-of-order operating effects before publication", () => {
  const copy = structuredClone(validateValuationSnapshot(snapshot));
  const row = copy.operating.valued[0];
  const price = { assumption: "10% lower closing price", changeUsdPerShare: -20 };
  row.sensitivityEffects = [price];
  assert.doesNotThrow(() => validateValuationSnapshot(copy));
  for (const effects of [[price, price], [{ ...price, changeUsdPerShare: NaN }],
    [{ assumption: "Flat operating margin", changeUsdPerShare: 1 }, price]]) {
    row.sensitivityEffects = effects;
    assert.throws(() => validateValuationSnapshot(copy), /sensitivity/);
  }
});

test("a material acquisition reaches the official valuation without changing its numbers", () => {
  const changed = validateValuationSnapshot(structuredClone(snapshot));
  const row = changed.operating.valued.find(item => item.ticker === "AAPL")!;
  const before = officialValuation("AAPL", row.issuerId, getRefreshedOperatingCompanyShadowLookup(changed)("AAPL", row.issuerId));
  row.materialAcquisition = { from: "2025-09-27", through: row.filingPeriodEnd };
  const after = officialValuation("AAPL", row.issuerId,
    getRefreshedOperatingCompanyShadowLookup(validateValuationSnapshot(changed))("AAPL", row.issuerId));
  assert.deepEqual(after, { ...before, materialAcquisition: row.materialAcquisition });
  row.materialAcquisition = { from: "2025-09-27", through: "2026-01-01" };
  assert.throws(() => validateValuationSnapshot(changed), /acquisition evidence/);
});
