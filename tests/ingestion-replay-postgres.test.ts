import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { EdgarSnapshot } from "../scripts/ingest-edgar.ts";
import { readFixtureSchema } from "./helpers/fixture-schema.ts";
import { createTestDatabase, skipWithoutPostgres } from "./helpers/postgres.ts";
import { tempDir } from "./helpers/temp-dir.ts";

test("the seeder preserves newer financial snapshots while accepting other companies", {
  skip: skipWithoutPostgres,
}, async (t) => {
  const temp = tempDir(t, "amber-seed-replay-");
  const { client, url } = await createTestDatabase(t, "amber_browser");
  const exec = promisify(execFile);
  await client.query(readFixtureSchema());
  const generated = join(temp, "src", "data", "generated");
  await mkdir(generated, { recursive: true });
  const snapshots = JSON.parse(await readFile("src/data/generated/companies.json", "utf8")) as EdgarSnapshot[];
  const template = snapshots.find((snapshot) => snapshot.ticker === "NVDA")!;
  const current = {
    ...template, ticker: "SEEDX", edgarFallback: undefined, cashAndEquiv: 9000, filingDiffs: [],
    lastFiling: { ...template.lastFiling, date: "2026-11-20", periodEnd: "2026-10-31" },
  };
  const stale = {
    ...current, cashAndEquiv: 1000, annuals: current.annuals.slice(0, 2),
    lastFiling: { ...current.lastFiling, date: "2026-08-20", periodEnd: "2026-07-31" },
  };
  async function seed(input: EdgarSnapshot[]) {
    await writeFile(join(generated, "companies.json"), JSON.stringify(input));
    await exec(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      "--import", resolve("tests/browser/postgres-preload.mjs"), resolve("scripts/seed-neon.ts"),
    ], {
      cwd: temp,
      env: {
        ...process.env,
        DATABASE_URL: "postgresql://fixture:fixture@db.amber-test.invalid/fixture",
        AMBER_BROWSER_TEST_DATABASE_URL: url.href,
      },
    });
  }
  async function company(ticker: string) {
    const { rows } = await client.query(`
      select cash_and_equiv, last_filing_date, (
        select array_agg(fiscal_year order by sort_order) from annual_financials where ticker = $1
      ) as fiscal_years
      from companies where ticker = $1
    `, [ticker]);
    return rows[0];
  }

  await seed([current]);
  await seed([stale, { ...stale, ticker: "SEEDY" }]);
  assert.deepEqual(await company("SEEDX"), {
    cash_and_equiv: 9000, last_filing_date: "2026-11-20",
    fiscal_years: current.annuals.map(({ fiscalYear }) => fiscalYear),
  });
  assert.deepEqual(await company("SEEDY"), {
    cash_and_equiv: 1000, last_filing_date: "2026-08-20",
    fiscal_years: stale.annuals.map(({ fiscalYear }) => fiscalYear),
  });

  const corrected = { ...current, cashAndEquiv: 9100, annuals: current.annuals.slice(1) };
  await seed([corrected]);
  assert.deepEqual(await company("SEEDX"), {
    cash_and_equiv: 9100, last_filing_date: "2026-11-20",
    fiscal_years: corrected.annuals.map(({ fiscalYear }) => fiscalYear),
  });

  // XBRL signals keep one id per company, so a reseed must refresh every displayed field.
  const signal = {
    ...template.filingDiffs[0], id: "seedx-xbrl-sbc", section: "Cash flow", category: "Capital Allocation" as const,
    headline: "SBC consumed 8%", materiality: "Watch" as const,
  };
  await seed([{ ...corrected, filingDiffs: [signal] }]);
  await seed([{ ...corrected, filingDiffs: [{ ...signal, headline: "SBC consumed 60%", materiality: "High" as const }] }]);
  assert.deepEqual((await client.query("select headline, materiality from filing_diffs where id = 'seedx-xbrl-sbc'")).rows,
    [{ headline: "SBC consumed 60%", materiality: "High" }]);

  // A failed SEC submissions request leaves only a guess from the company name.
  const sector = async () => (await client.query("select sector from companies where ticker = 'SEEDX'")).rows[0].sector;
  await seed([{ ...corrected, sector: "Semiconductors", businessFacts: { sic: 3674 } }]);
  await seed([{ ...corrected, sector: "Industrials & Materials", businessFacts: undefined }]);
  assert.equal(await sector(), "Semiconductors");
  await seed([{ ...corrected, sector: "Consumer & Retail", businessFacts: { sic: 5731 } }]);
  assert.equal(await sector(), "Consumer & Retail");
});
