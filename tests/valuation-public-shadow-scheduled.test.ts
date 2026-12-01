import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { commitSharedPreparation, scheduledShadowAction, scheduledSharedShadowAction, sharedPreparationPublishWindow } from "../scripts/valuation-research-public-shadow-scheduled.ts";
import { assembleProspectiveFundSources } from "../scripts/valuation-research-prospective-fund-sources.ts";
import { reviewMaturedCohorts } from "../scripts/valuation-research-checkpoint.ts";

const calendar = readProspectiveCalendar(JSON.parse(readFileSync(
  new URL("../research/valuation/prospective-calendar.json", import.meta.url), "utf8",
)));
const quarter = prospectiveQuarter(calendar, "2027q1");
const initial = {
  funds: false, registered: false, prepared: false, backupPrepared: false, frozen: false,
  entryComplete: false, missed: false, reviewed: false,
};
const registered = { ...initial, funds: true, registered: true };
const backupPrepared = { ...registered, backupPrepared: true };
const prepared = { ...registered, prepared: true };
const frozen = { ...prepared, frozen: true };
const action = (date: string, state = initial) => scheduledShadowAction(quarter, Date.parse(date), 15, state);

test("public shadow limits fund probes and derives decision and entry slots from the exchange calendar", () => {
  assert.equal(action("2027-02-08T15:00:00Z"), null);
  assert.deepEqual(action("2027-02-09T15:00:00Z"), { phase: "register", slot: "2027-02-09" });
  assert.deepEqual(action("2027-02-09T22:00:00Z"), action("2027-02-09T15:00:00Z"));
  assert.notDeepEqual(action("2027-03-31T15:30:00Z"), action("2027-03-31T16:00:00Z"));
  assert.equal(quarter.decision.closeAt, "2027-03-31T20:00:00.000Z");
  assert.equal(quarter.entry.closeAt, "2027-04-01T20:00:00.000Z");
  assert.equal(action("2027-03-31T03:59:00Z", registered), null);
  assert.match(action("2027-03-31T15:59:00Z", registered)?.slot ?? "", /^backup-/);
  assert.equal(action("2027-03-31T15:59:00Z", backupPrepared), null);
  assert.equal(action("2027-03-31T16:00:00Z", backupPrepared)?.phase, "prepare");
  assert.equal(action("2027-03-31T16:00:00Z", registered)?.phase, "prepare");
  assert.equal(action("2027-03-31T20:00:00Z", prepared), null);
  assert.equal(action("2027-03-31T20:05:00Z", prepared)?.phase, "freeze");
  assert.deepEqual(action("2027-03-31T20:35:00Z", prepared), action("2027-03-31T20:05:00Z", prepared));
  assert.notDeepEqual(action("2027-04-01T18:05:00Z", prepared), action("2027-04-01T18:35:00Z", prepared));
});

test("public shadow records missed windows and limits entry retries to the registered review deadline", () => {
  assert.equal(action("2027-03-31T20:05:00Z", registered)?.phase, "missed");
  assert.equal(action("2027-03-31T20:05:00Z", backupPrepared)?.phase, "freeze");
  assert.equal(action("2027-04-01T20:00:00Z", backupPrepared)?.phase, "missed");
  assert.equal(action("2027-04-01T20:00:00Z", prepared)?.phase, "missed");
  assert.equal(action("2027-04-01T20:00:00Z", { ...prepared, missed: true }), null);
  assert.equal(action("2027-04-01T20:00:00Z", frozen)?.phase, "entry");
  assert.deepEqual(action("2027-04-09T15:00:00Z", frozen), action("2027-04-09T22:00:00Z", frozen));
  assert.equal(action("2027-04-01T20:00:00Z", { ...frozen, entryComplete: true }), null);
  assert.equal(action("2027-04-15T20:00:00Z", frozen)?.phase, "entry");
  assert.equal(action("2027-04-15T20:01:00Z", frozen)?.phase, "review");
  assert.equal(action("2027-04-16T14:00:00Z", { ...frozen, reviewed: true }), null);
});

test("shared scheduling attempts hosted recovery when the local cohort was unavailable", () => {
  const shared = (date: string, state = initial) => scheduledSharedShadowAction(quarter, Date.parse(date), 15, state);
  assert.equal(shared("2027-03-30T15:00:00Z")?.phase, "register");
  assert.equal(shared("2027-03-31T20:05:00Z")?.phase, "freeze");
  assert.equal(shared("2027-04-01T20:05:00Z")?.phase, "entry");
  assert.equal(shared("2027-04-16T14:00:00Z")?.phase, "review");
  assert.equal(action("2027-03-31T20:05:00Z")?.phase, "missed");
});

test("verified local preparation can be published from decision day until entry close", () => {
  assert.equal(sharedPreparationPublishWindow(quarter, Date.parse("2027-03-31T03:59:59Z")), false);
  assert.equal(sharedPreparationPublishWindow(quarter, Date.parse("2027-03-31T04:00:00Z")), true);
  assert.equal(sharedPreparationPublishWindow(quarter, Date.parse("2027-03-31T20:00:01Z")), true);
  assert.equal(sharedPreparationPublishWindow(quarter, Date.parse("2027-04-01T19:59:59Z")), true);
  assert.equal(sharedPreparationPublishWindow(quarter, Date.parse("2027-04-01T20:00:00Z")), false);
});

test("shared preparation accepts the committed winner and preserves failures", async () => {
  const winner = { sha256: "a".repeat(64), bytes: Buffer.from("winner") };
  let builds = 0;
  let reads = 0;
  let validations = 0;
  const existing = await commitSharedPreparation({
    load: async () => { reads++; return winner; },
    build: () => { builds++; return Buffer.from("local"); },
    save: async () => { throw new Error("must not write"); },
    validate: (stored) => { assert.deepEqual(stored, winner); validations++; },
  });
  assert.equal(existing.sha256, winner.sha256);
  assert.equal(builds, 0);
  assert.equal(reads, 1);
  assert.equal(validations, 1);

  reads = 0;
  const raced = await commitSharedPreparation({
    load: async () => ++reads === 1 ? null : winner,
    build: () => { builds++; return Buffer.from("local"); },
    save: async () => { throw new Error("The hosted preparation conflicts with the immutable archive for this quarter."); },
    validate: (stored) => { assert.deepEqual(stored, winner); validations++; },
  });
  assert.equal(raced.sha256, winner.sha256);
  assert.equal(reads, 2);
  assert.equal(validations, 2);
  const offline = new Error("database unavailable");
  await assert.rejects(commitSharedPreparation({
    load: async () => null,
    build: () => Buffer.from("local"),
    save: async () => { throw offline; },
    validate: () => { throw new Error("unexpected winner"); },
  }), offline);
});

test("a missing large-cap source retries before decision day and preserves a replayable four-fund formation on decision day", async () => {
  const base = {
    ijr: { cik: "1100663", series: "S000004313" },
    spsm: { cik: "1064642", series: "S000041317" },
    ijh: { cik: "1100663", series: "S000004307" },
    mdy: { cik: "936958", series: null },
  };
  const accession = "0001234567-27-000001";
  const reportDate = "2026-12-31";
  const attempts: string[] = [];
  const read = async (name: string) => {
    attempts.push(name);
    const fund = base[name.split("-")[0] as keyof typeof base];
    if (!fund) throw new Error("SPY filing has yet to publish");
    const directory = `/Archives/edgar/data/${fund.cik}/${accession.replaceAll("-", "")}/`;
    if (name.endsWith(".atom")) return Buffer.from(
      `<feed><entry><updated>2027-03-25T12:00:00-04:00</updated><content><filing-type>NPORT-P</filing-type>` +
      `<accession-number>${accession}</accession-number><filing-href>https://www.sec.gov${directory}${accession}-index.htm</filing-href></content></entry></feed>`);
    if (name.endsWith(".html")) return Buffer.from(
      `>Accepted</div><div class="info">2027-03-25 12:00:00</div>>Period of Report</div>` +
      `<div class="info">${reportDate}</div><a href="${directory}primary_doc.xml">XML</a>`);
    return Buffer.from(`<formData><regCik>${fund.cik.padStart(10, "0")}</regCik><seriesId>${fund.series ?? ""}</seriesId>` +
      `<repPdDate>${reportDate}</repPdDate><invstOrSec><name>Listed issuer</name><cusip>037833100</cusip><assetCat>EC</assetCat>` +
      `<payoffProfile>Long</payoffProfile><valUSD>100</valUSD><pctVal>100</pctVal></invstOrSec></formData>`);
  };
  await assert.rejects(assembleProspectiveFundSources("collect", quarter.id, "2027-03-30T15:00:00Z", read),
    /Large-cap roster sources unavailable/);
  const day = "2027-03-31T14:30:00Z";
  const { receipt } = await assembleProspectiveFundSources("collect", quarter.id, day, read);
  assert.equal(receipt.funds.length, 4);
  assert.ok(receipt.largeCap?.status === "unavailable");
  assert.match(receipt.largeCap.reason, /SPY filing/);
  assert.match(receipt.largeCap.registrationSha256, /^[a-f0-9]{64}$/);
  assert.ok(attempts.includes("spy-catalog.atom"));
  assert.ok(Object.keys(receipt.sources).every((name) => !name.startsWith("spy-")));
  attempts.length = 0;
  const replay = await assembleProspectiveFundSources("collect", quarter.id, day, read, undefined, receipt.largeCap);
  assert.deepEqual(replay.receipt, receipt);
  assert.ok(!attempts.includes("spy-catalog.atom"));
});

test("public reviews retain distinct cohorts when the recurring ranking roster adds large caps", () => {
  const previous = prospectiveQuarter(calendar, "2026q4");
  const shared = { model: "checkout", prior: "incumbent", checkpoints: [], investigateDrift: null };
  const report = reviewMaturedCohorts({ calendar, now: Date.parse("2027-04-01T22:00:00Z"), minimumMaturedCohorts: 4,
    cohorts: [{ ...shared, quarter: previous, digest: "previous" },
      { ...shared, quarter, digest: "expanded", rosterDefinition: "public-six-fund" }] });
  assert.equal(report.cohortStatus[0].rosterDefinition, undefined);
  assert.equal(report.cohortStatus[1].rosterDefinition, "public-six-fund");
  const primary = report.pairedEvidence.filter(({ horizon }) => horizon === 5);
  assert.deepEqual(primary.map(({ rosterDefinition }) => rosterDefinition), [undefined, "public-six-fund"]);
});
