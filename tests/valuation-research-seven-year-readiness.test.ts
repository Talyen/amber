import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { collectionGate, custody, maturity, readiness } from "../scripts/valuation-research-seven-year-readiness.ts";
const privateFixtureAvailable = existsSync(new URL("../research/valuation/fair-value-seven-year-registration.json", import.meta.url));

const old = { from: "2012-06-30", through: "2020-01-02", digest: "1".repeat(64), status: "sealed" };
const spent = { from: "2019-12-31", through: "2026-06-30", digest: "2".repeat(64), status: "spent" };
const history = { reservations: { old, spent } };
const window = { from: "2020-06-30", through: "2027-06-30" };
const extra = { from: "2027-01-01", through: "2030-01-01", digest: "3".repeat(64) };

test("merges recorded reservations with current ledger and rejects overlapping active additions", () => {
  assert.deepEqual(custody(history, { reservations: {} }, window), []);
  assert.deepEqual(custody(history, { reservations: { extra } }, window), ["extra"]);
  assert.deepEqual(custody(history, { reservations: { extra: { ...extra, status: "spent" } } }, window), []);
  assert.deepEqual(custody(history, { reservations: {} }, { from: "2019-06-28", through: "2026-06-30" }), ["old"]);
  assert.throws(() => custody(history, { reservations: { old: { ...old, digest: "4".repeat(64) } } }, window), /Conflicting/);
  assert.throws(() => custody(history, { reservations: { extra: { ...extra, status: "mystery" } } }, window), /Unknown/);
  assert.throws(() => custody(history, {} as never, window), /Missing authoritative/);
});

test("requires a covered exchange calendar and the first regular maturity close", () => {
  const cal = { from: "2026-10-01", through: "2028-12-31", closed: [], earlyCloses: [] };
  assert.equal(maturity(cal, "2020-06-30", "2027-06-30", "2027-06-30T20:00:00.000Z"), "2027-06-30");
  assert.throws(() => maturity({ ...cal, closed: ["2027-06-30"] }, "2020-06-30", "2027-06-30", "2027-06-30T20:00:00.000Z"), /first scheduled/);
  assert.throws(() => maturity({ ...cal, earlyCloses: ["2027-06-30"] }, "2020-06-30", "2027-06-30", "2027-06-30T20:00:00.000Z"), /early close/);
  assert.throws(() => maturity({ ...cal, through: "2027-06-29" }, "2020-06-30", "2027-06-30", "2027-06-30T20:00:00.000Z"), /does not cover/);
});

test("collection stays blocked before close, without a current ledger, or with a reservation", () => {
  const close = "2027-06-30T20:00:00.000Z";
  assert.equal(collectionGate(new Date("2027-06-30T19:59:59.999Z"), close, []).allowed, false);
  assert.equal(collectionGate(new Date(close), close, null).allowed, false);
  assert.equal(collectionGate(new Date(close), close, ["other"]).allowed, false);
  assert.equal(collectionGate(new Date(close), close, []).allowed, true);
});


test("rejects substituted raw and compressed forecast packets before parsing", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, () => {
  assert.throws(() => readiness(Buffer.from("{}"), null, new Date()), /Unexpected original forecast file/);
  assert.throws(() => readiness(gzipSync("{}"), null, new Date()), /Unexpected forecast archive/);
});
