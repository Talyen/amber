import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { replayArchivedResearchForecasts, type DecisionLedger, type ResearchForecastReplay } from "./valuation-research-prospective.ts";

export const publicForecastReplayFile = "forecast-replay-inputs.json.gz";
type Receipt = { forecastLedgerSha256: string; runtime: string; decision: ResearchForecastReplay["quarter"]["decision"];
  futureFairValueVersion?: ResearchForecastReplay["futureFairValueVersion"];
  receiptSha256: Record<string, string>; engineSha256: Record<keyof ResearchForecastReplay["bundles"], string> };
type EncodedEngine = { base64: string; files: ResearchForecastReplay["bundles"]["checkout"]["files"] };
type ReplayPacket = Omit<ResearchForecastReplay, "bundles"> & { schemaVersion: 1;
  bundles: Record<keyof ResearchForecastReplay["bundles"], EncodedEngine> };
const json = <T>(raw: Buffer) => JSON.parse(raw.toString("utf8")) as T;

export function writePublicForecastReplay(output: string, { bundles, ...state }: ResearchForecastReplay) {
  const serial = ({ bytes, files }: ResearchForecastReplay["bundles"]["checkout"]): EncodedEngine =>
    ({ base64: bytes.toString("base64"), files });
  const encoded: ReplayPacket = { schemaVersion: 1, ...state,
    bundles: { legacy: serial(bundles.legacy), incumbent: serial(bundles.incumbent), checkout: serial(bundles.checkout) } };
  const bytes = gzipSync(encode(encoded));
  writeFileSync(join(dirname(output), publicForecastReplayFile), bytes, { flag: "wx", mode: 0o600 });
  return sha256(bytes);
}

async function verify(packet: string, ledgerPath: string, receiptPath: string) {
  assert.equal(basename(packet), publicForecastReplayFile);
  const ledgerBytes = readFileSync(ledgerPath);
  const packetBytes = readFileSync(packet);
  const receipt = json<Receipt>(readFileSync(receiptPath));
  assert.equal(sha256(ledgerBytes), receipt.forecastLedgerSha256, "The original forecast ledger failed its checksum.");
  assert.equal(sha256(packetBytes), receipt.receiptSha256[publicForecastReplayFile], "The replay inputs failed their checksum.");
  assert.equal(process.version, receipt.runtime, "Use the Node version recorded by the original forecast.");
  const { schemaVersion, bundles: encoded, ...state } = json<ReplayPacket>(gunzipSync(packetBytes));
  assert.equal(schemaVersion, 1);
  assert.deepEqual(state.quarter.decision, receipt.decision);
  assert.equal(state.futureFairValueVersion, receipt.futureFairValueVersion, "The future fair-value version differs from the freeze receipt.");
  const engine = (name: keyof typeof encoded) => {
    const { base64, files } = encoded[name];
    const bytes = Buffer.from(base64, "base64");
    assert.equal(sha256(bytes), receipt.engineSha256[name], name);
    return { bytes, files };
  };
  const bundles = { legacy: engine("legacy"), incumbent: engine("incumbent"), checkout: engine("checkout") };
  const replayed = await replayArchivedResearchForecasts({ ...state, bundles });
  const frozen = json<Omit<DecisionLedger, "rows"> & {
    rows: Array<DecisionLedger["rows"][number] & { cashConversionBasis?: unknown; profitabilityBasis?: unknown }>;
  }>(ledgerBytes);
  // The supplemental filing diagnostics have their own formation protocols.
  const rows = frozen.rows.map(({ cashConversionBasis: _cash, profitabilityBasis: _profitability, ...row }) => row);
  const contentHash = (value: unknown) => sha256(encode(value));
  assert.equal(contentHash(replayed.rows), contentHash(rows), "The archived engine forecasts differ from the replay.");
  assert.equal(contentHash(replayed.modelInputs), contentHash(frozen.modelInputs), "The archived resolved inputs differ from the replay.");
  assert.equal(contentHash(replayed.portfolios), contentHash(frozen.portfolios), "The archived model portfolio selections differ from the replay.");
  return { status: "verified-engine-replay", decision: state.quarter.decision, rows: rows.length,
    portfolios: Object.keys(replayed.portfolios).length, forecastLedgerSha256: receipt.forecastLedgerSha256,
    replayInputsSha256: receipt.receiptSha256[publicForecastReplayFile], engineSha256: receipt.engineSha256 };
}

if (import.meta.main) {
  const [packet, ledger, receipt, ...extra] = process.argv.slice(2);
  assert.ok(packet && ledger && receipt && !extra.length, "Supply the packed inputs, forecast ledger and its archived receipt.");
  console.log(encode(await verify(packet, ledger, receipt)));
}
