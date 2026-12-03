import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDate } from "./valuation-research-time.ts";

type Window = { from: string; through: string };
type RecordedUse = Window & { digest: string };
type History = {
  artifacts: Record<string, string>;
  reservations: Record<string, RecordedUse & { status: string; claimedBy?: string }>;
  recordedDevelopmentPanels: Record<string, string>;
  consumedOutcomePanels: Record<string, string>;
  historicalDevelopmentGate: { replay: string };
};
type LegacyRow = {
  formation: string;
  snapshot: { cik?: string | number; ticker: string; priceAsOf: string };
  results: Record<string, { date: string; totalGrowth?: number | null; fundamentals?: object | null; fundamentalsAvailableOn?: string }>;
};
type Label = Window & { horizon: number; target: "shareholder-wealth" | "reported-fundamentals"; publicationDateKnown?: boolean };

const repo = fileURLToPath(new URL("../", import.meta.url));
const runRoot = resolve(repo, ".valuation-backtest");
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const history = JSON.parse(readFileSync(resolve(repo, "research/valuation/history.json"), "utf8")) as History;
const checks = new Set(Object.values(history.reservations).filter(({ status }) => status !== "spent").map(({ digest }) => digest));

function checked(bytes: Buffer, digest: string) {
  if (hash(bytes) !== digest || checks.has(digest)) throw new Error("A source hash is invalid or belongs to a protected reservation.");
  return bytes;
}

function artifact(name: string) {
  const digest = history.artifacts[name];
  if (!/^[0-9a-f]{64}$/.test(digest ?? "") || checks.has(digest)) throw new Error(`Unregistered archive artifact: ${name}`);
  return checked(readFileSync(resolve(runRoot, "snapshots/objects", digest)), digest);
}

function inventory(bytes: Buffer, source: string, use: string) {
  const { panel } = JSON.parse(bytes.toString()) as { panel: LegacyRow[] };
  if (!Array.isArray(panel) || !panel.length) throw new Error(`Expected historical observation rows in ${source}`);
  const rows = panel.map(({ formation, snapshot, results }) => {
    if (!isDate(formation) || !isDate(snapshot.priceAsOf)) throw new Error(`Missing formation clock in ${source}`);
    const cik = String(snapshot.cik ?? "");
    const issuer = /^\d{1,10}$/.test(cik) && Number(cik) > 0 ? cik.padStart(10, "0") : null;
    const labels: Label[] = [];
    for (const [h, observed] of Object.entries(results)) {
      const horizon = Number(h);
      if (!observed || ![1, 3, 5, 7].includes(horizon) || !isDate(observed.date) || observed.date < snapshot.priceAsOf) continue;
      const window = { from: snapshot.priceAsOf, through: observed.date };
      if (Number.isFinite(observed.totalGrowth)) labels.push({ ...window, horizon, target: "shareholder-wealth" });
      if (observed.fundamentals && Object.keys(observed.fundamentals).length) {
        const available = observed.fundamentalsAvailableOn;
        const publicationDateKnown = typeof available === "string" && isDate(available);
        labels.push({ ...window, through: publicationDateKnown && available > window.through ? available : window.through,
          horizon, target: "reported-fundamentals", publicationDateKnown });
      }
    }
    return { issuer, formation, quoteDate: snapshot.priceAsOf, reportedTicker: snapshot.ticker, labels };
  });
  const status = { source, use, sha256: hash(bytes), rows: rows.length, unidentifiedRows: rows.filter(({ issuer }) => !issuer).length,
    issuers: new Set(rows.flatMap(({ issuer }) => issuer ?? [])).size,
    formations: [...new Set(rows.map(({ formation }) => formation))].sort(),
    labels: Object.fromEntries([...Map.groupBy(rows.flatMap(({ labels }) => labels), ({ target, horizon }) => target + "-" + horizon)]
      .map(([target, retained]) => [target, retained.length]).sort(([a], [b]) => String(a).localeCompare(String(b)))) };
  return { status, rows };
}

const overlapping = (a: Window, b: Window) => a.from <= b.through && b.from <= a.through;
type IndexedPanel = ReturnType<typeof inventory>;

function historicalRosters() {
  const source = (file: string) => {
    const path = `development-panels/${file}`;
    const bytes = readFileSync(resolve(runRoot, path));
    return { path, sha256: hash(bytes), bytes };
  };
  const earlier = source("pre-dotcom-1996/roster.json");
  const preCrisis = source("pre-crisis-2004/holdings.json");
  const corroboration = source("2014-corroboration/rosters.json");
  const receipts = source("2014-corroboration/evaluation-receipts.json");
  const earlierData = JSON.parse(earlier.bytes.toString()) as Record<string, { reportedDate: string; securities: unknown[] }>;
  const preCrisisData = JSON.parse(preCrisis.bytes.toString()) as Record<string, { asOf: string; holdings: unknown[] }>;
  const corroborationData = JSON.parse(corroboration.bytes.toString()) as Record<string, { filed: string; members: number; sample: unknown[] }>;
  const receiptData = JSON.parse(receipts.bytes.toString()) as { receipts: unknown[] };
  return {
    "1996": { source: earlier.path, sha256: earlier.sha256, original:
      Object.fromEntries(Object.entries(earlierData).map(([fund, value]) => [fund, { rosterDate: value.reportedDate, holdings: value.securities.length }])) },
    "2004": { source: preCrisis.path, sha256: preCrisis.sha256, original:
      Object.fromEntries(Object.entries(preCrisisData).map(([fund, value]) => [fund, { rosterDate: value.asOf, holdings: value.holdings.length }])) },
    "2014": { source: corroboration.path, sha256: corroboration.sha256, original:
      Object.fromEntries(Object.entries(corroborationData).map(([fund, value]) =>
        [fund, { filingDate: value.filed, holdings: value.members, sampled: value.sample.length }])),
      evaluationReceipts: { source: receipts.path, sha256: receipts.sha256, rows: receiptData.receipts.length } },
  };
}

function exposureComparison(input: IndexedPanel, development: IndexedPanel[]) {
  const byIssuer = Map.groupBy(development.flatMap(({ rows }) => rows).filter(({ issuer }) => issuer !== null), ({ issuer }) => issuer);
  const known = input.rows.filter(({ issuer }) => issuer !== null);
  const shared = known.filter(({ issuer }) => byIssuer.has(issuer));
  const sameFormation = shared.filter(({ issuer, formation }) => byIssuer.get(issuer)!.some((row) => row.formation === formation));
  const overlappingWealth = shared.filter(({ issuer, labels }) => {
    const previous = byIssuer.get(issuer)!.flatMap((row) => row.labels.filter(({ target }) => target === "shareholder-wealth"));
    return labels.some((label) => label.target === "shareholder-wealth" && previous.some((interval) => overlapping(label, interval)));
  });
  return { rows: input.rows.length, identifiedRows: known.length, seenIssuerRows: shared.length,
    seenIssuerFormationRows: sameFormation.length, overlappingWealthRows: overlappingWealth.length,
    overlappingWealthIssuers: new Set(overlappingWealth.map(({ issuer }) => issuer)).size };
}

function collect() {
  const ledger = JSON.parse(artifact("original-ledger.json").toString()) as { trials: Record<string, { development: RecordedUse }> };
  const legacy = ledger.trials["legacy-vs-revised"].development;
  const legacyPath = "development-panels/largecap-2017-2023.json";
  const original = inventory(checked(readFileSync(resolve(runRoot, legacyPath)), legacy.digest), legacyPath, "original development trials");
  const archive = history.historicalDevelopmentGate.replay;
  artifact(archive);
  const archivePath = resolve(runRoot, "snapshots/objects", history.artifacts[archive]);
  const freeze = ["large", "mid", "small", "small-extra", "window-core", "five-core"].map((member) => {
    const receipt = `development-gate-pass/receipts/inflation-normalized-real-and-inflation-${member}.json`;
    const { role, panel } = JSON.parse(artifact(receipt).toString()) as { role: string; panel: RecordedUse };
    if (role !== "development") throw new Error(`The archive receipt does not identify prior development use: ${receipt}`);
    const name = `panels/${member}.json`;
    const bytes = checked(execFileSync("tar", ["-xOzf", archivePath, name], { maxBuffer: 32 * 1024 * 1024 }), panel.digest);
    return { ...inventory(bytes, `${archive}:${name}`, "recorded development gate"), receipt };
  });
  const recent = history.reservations.recent;
  if (recent.status !== "spent") throw new Error("The recent panel remains restricted.");
  const recentPath = "holdouts/shareholder-returns/recent/panel.json";
  const scored = inventory(checked(readFileSync(resolve(runRoot, recentPath)), recent.digest), recentPath, "spent independent validation");
  const knownPublic = ["archive-repaired-2011-2014", "public-payout-and-era-recovery"].flatMap((root) =>
    ["large-2014.json", "mid-2014.json", "small-2014.json", "earlier-mdy-seven-year.json", "earlier-spy-seven-year.json",
      ...(root === "public-payout-and-era-recovery" ? ["earlier-vioo-seven-year.json"] : [])].map((file) => {
      const path = `development-panels/${root}/${file}`;
      const bytes = readFileSync(resolve(runRoot, path));
      if (checks.has(hash(bytes))) throw new Error(`Development path resolves to a protected panel: ${path}`);
      return inventory(bytes, path, "previously explored public recovery");
    }));
  const earlier = JSON.parse(artifact("independent-issuers-2010-2012.json").toString()) as {
    validation: RecordedUse; metrics: { observations: number; issuers: number };
  };
  const midcap = history.reservations.midcap;
  const mdy = knownPublic.filter(({ status }) => status.source.endsWith("earlier-mdy-seven-year.json"));
  const development = [original, ...freeze];
  const recordedDevelopment = [
    { ...original.status, receipt: "original-ledger.json" },
    ...freeze.map(({ status, receipt }) => ({ ...status, receipt })),
  ];
  if (Object.keys(history.recordedDevelopmentPanels).length !== recordedDevelopment.length ||
      recordedDevelopment.some(({ sha256, receipt }) => history.recordedDevelopmentPanels[sha256] !== receipt) ||
      history.consumedOutcomePanels[earlier.validation.digest] !== "independent-issuers-2010-2012.json") {
    throw new Error("The historical panel registry disagrees with the recovered use receipts.");
  }
  return {
    schemaVersion: 1, policy: "Issuer IDs are issuer CIKs, with legacy tickers retained as recorded labels. Wealth overlap compares closed decision-to-outcome intervals. Unknown filing dates stay unknown.",
    recordedDevelopment,
    originalRosters: historicalRosters(),
    spentRecent: { ...scored.status, vsRecordedDevelopment: exposureComparison(scored, development) },
    recovered: knownPublic.map(({ status }) => status),
    unresolved: {
      completedEarlierIssuerTrial: { ...earlier.validation, report: "independent-issuers-2010-2012.json",
        observations: earlier.metrics.observations, issuers: earlier.metrics.issuers, issuerRowsRecovered: false },
      claimedEarlierLargeCap: history.reservations["earlier-large-cap"],
      sealedMidcap: { ...midcap, publicMdyIssuerCount: new Set(mdy.flatMap(({ rows }) =>
        rows.filter((row) => row.labels.some((label) => overlapping(label, midcap))).flatMap(({ issuer }) => issuer ?? []))).size,
        overlapWithReservedIssuerIdentities: "unknown; outcome-blind issuer roster required" },
      earlierEraCoverage: "The 1996 and 2004 recovery records do not establish exhaustive issuer exposure.",
    },
    panels: [original, ...freeze, scored, ...knownPublic],
  };
}

const output = process.argv[2];
if (!output || process.argv.length !== 3) throw new Error("Usage: valuation-research-exposure.ts OUTPUT_JSON");
writeFileSync(resolve(output), JSON.stringify(collect(), null, 2) + "\n", { flag: "wx" });
