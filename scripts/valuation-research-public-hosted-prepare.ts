import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exchangeDate } from "../src/lib/market-price.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { verifiedPreparationMembers } from "./valuation-research-public-preparation-backup.ts";
import { publicPreparationAvailable, publicPreparationDirectory } from "./valuation-research-public-shadow-preparation.ts";
import { loadPublicShadowRegistration } from "./valuation-research-public-shadow-registration.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";

type Fund = { ticker: string; cik: string; accession: string; directory: string; indexSha256: string; filingSha256: string };

function beforeDecision(now: number, decision: { date: string; closeAt: string }) {
  assert.ok(Number.isFinite(now) && exchangeDate(now) === decision.date && now < Date.parse(decision.closeAt),
    "The hosted public preparation requires the registered decision session before its close.");
}

async function collectSource(url: string, expected: string, path: string) {
  assert.match(expected, /^[a-f0-9]{64}$/);
  const response = await fetch(url, {
    headers: { "User-Agent": process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com" },
    redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`SEC fund source returned HTTP ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(sha256(bytes), expected, `The pinned fund filing changed: ${url}`);
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
}

async function collector(script: string, args: string[], receipt: string) {
  const output = openSync(receipt, "wx", 0o600);
  try {
    const child = spawn(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", script, ...args,
    ], { stdio: ["ignore", output, "inherit"] });
    await new Promise<void>((done, failed) => {
      child.once("error", failed);
      child.once("close", (code, signal) => {
        if (code === 0) done();
        else failed(new Error(`Public preparation collector ${script} failed: ${signal ?? code}.`));
      });
    });
  } finally {
    closeSync(output);
  }
}

export async function collectHostedPublicPreparation(archive: string): Promise<void> {
  const target = resolve(archive);
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const scope = loadPublicShadowRegistration(calendar, target);
  assert.ok(scope.quarter === "2026q4" && !scope.quarterly, "Hosted preparation is registered only for the first public cohort.");
  beforeDecision(Date.now(), scope.decision);
  const destination = publicPreparationDirectory(target, "early-backup");
  if (publicPreparationAvailable(target, "early-backup")) {
    verifiedPreparationMembers(target, "early-backup", scope, "preparation", Date.now());
    beforeDecision(Date.now(), scope.decision);
    return;
  }
  assert.ok(!existsSync(destination), "An incomplete early preparation already exists.");
  const funds = scope.roster.funds as Fund[];
  assert.deepEqual(funds.map(({ ticker }) => ticker), ["IJR", "SPSM", "IJH", "MDY"]);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const staged = mkdtempSync(join(target, ".hosted-preparation-"));
  const root = publicPreparationDirectory(staged, "early-backup");
  mkdirSync(root, { mode: 0o700 });
  try {
    for (const fund of funds) {
      assert.match(fund.cik, /^\d{1,10}$/);
      assert.match(fund.accession, /^\d{10}-\d{2}-\d{6}$/);
      const directory = `https://www.sec.gov/Archives/edgar/data/${fund.cik}/${fund.accession.replaceAll("-", "")}/`;
      assert.equal(fund.directory, directory);
      const ticker = fund.ticker.toLowerCase();
      await collectSource(new URL(fund.accession + "-index.htm", directory).href, fund.indexSha256, join(root, ticker + "-index.html"));
      await delay(250);
      await collectSource(new URL("primary_doc.xml", directory).href, fund.filingSha256, join(root, ticker + "-september.xml"));
      await delay(250);
    }
    beforeDecision(Date.now(), scope.decision);
    await collector("scripts/valuation-research-prospective-equity-intake.ts",
      [root, join(root, "equity-ledger.json"), "collect"], join(root, "identity-intake.json"));
    beforeDecision(Date.now(), scope.decision);
    await collector("scripts/valuation-research-prospective-issuer-catalogs.ts",
      [root, "collect", join(root, "cat-ledger.json")], join(root, "catalog-intake.json"));
    const completedAt = Date.now();
    beforeDecision(completedAt, scope.decision);
    verifiedPreparationMembers(staged, "early-backup", scope, "preparation", completedAt);
    beforeDecision(Date.now(), scope.decision);
    try {
      renameSync(root, destination);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") ||
          !publicPreparationAvailable(target, "early-backup")) throw error;
      verifiedPreparationMembers(target, "early-backup", scope, "preparation", Date.now());
      beforeDecision(Date.now(), scope.decision);
    }
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
