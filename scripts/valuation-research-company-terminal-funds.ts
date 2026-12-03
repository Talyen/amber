import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "./valuation-research-engine-archive.ts";
import {
  FundRosterUnavailable, readOriginalFundFiling, verifyOriginalFundIdentity,
} from "./valuation-research-prospective-fund-sources.ts";

type Fund = { cik: string; series?: string; url?: string };
export type Outcome = { close: string; reportDate: string; funds: Record<string, Fund> };
type Source = { url: string; sha256: string };
type Packet = {
  formation: string;
  formationRegistrationSha256: string;
  terminal: string;
  reportDate: string;
  sources: Record<string, Source>;
};
const benchmark = "https://fred.stlouisfed.org/graph/fredgraph.csv?id=SP500";
let previousSecRequest = 0;

function atomicWrite(directory: string, name: string, raw: Buffer | string) {
  const scratch = mkdtempSync(join(directory, ".capture-"));
  try {
    const temporary = join(scratch, name);
    writeFileSync(temporary, raw);
    renameSync(temporary, join(directory, name));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function download(url: string) {
  if (new URL(url).hostname === "www.sec.gov") {
    const remaining = 220 - (Date.now() - previousSecRequest);
    if (remaining > 0) await delay(remaining);
    previousSecRequest = Date.now();
  }
  const response = await fetch(url, {
    headers: { "User-Agent": process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com" },
    redirect: "error",
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}.`);
  const data = Buffer.from(await response.arrayBuffer());
  if (!data.length || data.length > 4 * 1024 * 1024) throw new Error(`Unexpected response size for ${url}.`);
  return data;
}

function verifyFundUrl(url: string, spec: Fund) {
  const address = new URL(url);
  assert.equal(address.origin, "https://www.sec.gov");
  const path = new RegExp(`^/Archives/edgar/data/${Number(spec.cik)}/\\d{18}/primary_doc\\.xml$`);
  assert.match(address.pathname, path);
  assert.ok(!address.search && !address.hash);
  if (spec.url) assert.equal(url, spec.url);
}

function benchmarkHasCloses(raw: Buffer, expected: string[]) {
  const [header, ...observations] = raw.toString("utf8").trim().split(/\r?\n/);
  assert.equal(header, "observation_date,SP500");
  const prices = new Map(observations.map(line => line.split(",", 2) as [string, string]));
  return expected.every(date => Number(prices.get(date)) > 0);
}

export async function captureTerminalFunds(directory: string, formation: string, formationRegistrationSha256: string,
                                           outcome: Outcome, closeAt: string) {
  if (Date.now() <= Date.parse(closeAt)) throw new Error(`The registered outcome close is ${closeAt}.`);
  const identity = { formation, formationRegistrationSha256, terminal: outcome.close, reportDate: outcome.reportDate };
  mkdirSync(directory, { recursive: true });
  const manifestName = "fund-sources.json";
  const path = join(directory, manifestName);
  const packet: Packet = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { ...identity, sources: {} };
  for (const [key, value] of Object.entries(identity)) assert.equal(packet[key as keyof Packet], value);
  const save = () => atomicWrite(directory, manifestName, JSON.stringify(packet, null, 2) + "\n");
  const existing = (name: string): { bytes: Buffer; url: string } | null => {
    const pin = packet.sources[name];
    if (!pin) return null;
    const bytes = readFileSync(join(directory, name));
    assert.equal(sha256(bytes), pin.sha256, `${name} changed after capture.`);
    return { bytes, url: pin.url };
  };
  const store = (name: string, bytes: Buffer, url: string) => {
    const original = join(directory, name);
    if (existsSync(original)) assert.deepEqual(readFileSync(original), bytes, `${name} already contains different evidence.`);
    else atomicWrite(directory, name, bytes);
    packet.sources[name] = { url, sha256: sha256(bytes) };
    save();
  };

  const pending = [];
  for (const [name, spec] of Object.entries(outcome.funds)) {
    assert.match(name, /^[a-z0-9-]+\.xml$/);
    const fund = { ticker: name.replace(/\.xml$/, ""), cik: String(Number(spec.cik)), series: spec.series ?? null };
    let result = existing(name);
    if (!result) {
      try {
        if (spec.url) {
          verifyFundUrl(spec.url, spec);
          result = { url: spec.url, bytes: await download(spec.url) };
        } else {
          const filing = await readOriginalFundFiling(fund, outcome.reportDate, Date.now(), (_, url) => download(url));
          result = { url: filing.filingUrl, bytes: filing.bytes };
        }
      } catch (error) {
        if (!(error instanceof FundRosterUnavailable)) throw error;
        pending.push(name);
        continue;
      }
    }
    verifyFundUrl(result.url, spec);
    verifyOriginalFundIdentity(result.bytes.toString("utf8"), fund, outcome.reportDate);
    if (!packet.sources[name]) store(name, result.bytes, result.url);
  }

  const saved = existing("sp500.csv");
  const index = saved?.bytes ?? await download(benchmark);
  if (saved) assert.equal(saved.url, benchmark);
  if (benchmarkHasCloses(index, [formation, outcome.close])) {
    if (!saved) store("sp500.csv", index, benchmark);
  } else {
    assert.ok(!saved, "The pinned benchmark is missing a registered close.");
    pending.push("sp500.csv");
  }
  save();
  return { ...packet, ready: pending.length === 0, pending };
}
