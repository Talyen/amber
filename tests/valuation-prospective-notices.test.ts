import assert from "node:assert/strict";
import test from "node:test";
import { collectDelistingNotices, readDelistingNotices } from "../scripts/valuation-research-delisting-notices.ts";

const row = "1234567|Example Company|25-NSE|20200930|edgar/data/1234567/0001354457-20-000123.txt";
const directory = (name: string, files: string[]) => Buffer.from(JSON.stringify({
  directory: { name, item: files.map((file) => ({ name: file })) },
}));
const master = (received: string, rows: string[]) => Buffer.from([
  "Description:           Daily Index of EDGAR Dissemination Feed",
  `Last Data Received:    ${received}`,
  "",
  "CIK|Company Name|Form Type|Date Filed|File Name",
  "--------------------------------------------------------------------------------",
  ...rows,
  "",
].join("\r\n"));

test("daily delisting notices retain issuer-specific rows and the original filing clock", () => {
  const sameFiling = "1354457|Exchange|25-NSE|20200930|edgar/data/1354457/0001354457-20-000123.txt";
  const unrelated = "1234567|Example Company|8-K|20201001|edgar/data/1234567/0001234567-20-000123.txt";
  const source = master("Oct 1, 2020", [row, sameFiling, unrelated, row]);
  const receipt = readDelistingNotices("2020-10-01", source);
  assert.equal(receipt.notices.length, 2);
  assert.deepEqual(receipt.notices.map(({ issuerId }) => issuerId), ["0001234567", "0001354457"]);
  assert.ok(receipt.notices.every(({ filedDate }) => filedDate === "2020-09-30"));
  assert.equal(receipt.notices[0].filingUrl, "https://www.sec.gov/Archives/edgar/data/1234567/0001354457-20-000123.txt");
  assert.match(receipt.sourceSha256, /^[0-9a-f]{64}$/);
  assert.throws(() => readDelistingNotices("2020-10-02", source), /Invalid SEC master index/);
  assert.throws(() => readDelistingNotices("2020-10-01", master("Oct 1, 2020", [row.replace("edgar/data/1234567", "edgar/data/7654321")])),
    /Invalid Form 25/);
});

test("delisting collection crosses quarters, skips saved indexes and records published zero-notice days", async () => {
  const prefix = "/edgar/daily-index/2020/";
  const sources = new Map([
    [`${prefix}QTR3/index.json`, directory("daily-index/2020/QTR3/", ["master.20200930.idx"])],
    [`${prefix}QTR4/index.json`, directory("daily-index/2020/QTR4/", ["master.20201001.idx", "master.20201002.idx", "form.20201002.idx"])],
    [`${prefix}QTR4/master.20201001.idx`, master("Oct 1, 2020", [row])],
    [`${prefix}QTR4/master.20201002.idx`, master("Oct 2, 2020", [])],
  ]);
  const read = async (path: string) => {
    const source = sources.get(path);
    assert.ok(source, `Unexpected download ${path}`);
    return source;
  };
  const saved: ReturnType<typeof readDelistingNotices>[] = [];
  const summary = await collectDelistingNotices("2020-09-30", "2020-10-04", read, new Set(["2020-09-30"]), async (receipt) => {
    saved.push(receipt);
  });
  assert.deepEqual(summary, { published: 3, scanned: 2, alreadyCaptured: 1, notices: 1 });
  assert.deepEqual(saved.map(({ indexDate, notices }) => [indexDate, notices.length]), [["2020-10-01", 1], ["2020-10-02", 0]]);
});
