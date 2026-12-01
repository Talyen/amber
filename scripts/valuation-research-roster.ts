import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { SaxesParser } from "saxes";

export type Holding = {
  securityId: string;
  cusip: string | null;
  isin: string | null;
  name: string;
  issuerLei: string | null;
  assetCategory: string;
  valueUsd: number;
  fundWeightPct: number;
  disposition: "candidate-equity" | "non-equity";
};

export function readNportValuations(xml: string, { equitiesOnly = false } = {}) {
  const fields = new Set([
    "name", "lei", "cusip", "assetCat", "payoffProfile", "valUSD", "pctVal",
    "balance", "units", "curCd", "fairValLevel",
  ]);
  const rows: Holding[] = [];
  const sourceOrder = new Map<string, number>();
  const excludedHoldings: { row: number; name: string; assetCategory: string; payoffProfile: string }[] = [];
  const levelOneUsdMarks = new Map<string, number>();
  const filedTickers = new Map<string, string>();
  const stack: string[] = [];
  let record: Record<string, string> | undefined;
  let period = "";
  let originalHoldings = 0;
  const parser = new SaxesParser();
  parser.on("opentag", ({ name, attributes }) => {
    stack.push(name);
    if (name === "invstOrSec") record = {};
    if (record && (name === "isin" || name === "ticker") && stack.at(-2) === "identifiers") {
      record[name] = attributes.value;
    }
    if (record && name === "assetConditional" && stack.at(-2) === "invstOrSec" &&
        attributes.assetCat === "OTHER" && attributes.desc?.trim()) {
      record.assetConditional = attributes.assetCat;
    }
  });
  parser.on("text", (value) => {
    const field = stack.at(-1);
    if (field === "repPdDate") period += value;
    if (record && field && fields.has(field) && stack.at(-2) === "invstOrSec") {
      record[field] = (record[field] ?? "") + value;
    }
  });
  parser.on("closetag", ({ name }) => {
    stack.pop();
    if (name !== "invstOrSec" || !record) return;
    const holding = record;
    record = undefined;
    originalHoldings += 1;
    const { name: issuerName, lei, cusip, isin, payoffProfile, valUSD, pctVal, ticker } = holding;
    if (holding.assetCat && holding.assetConditional) throw new Error(`Conflicting N-PORT asset types at row ${originalHoldings}`);
    const assetCat = holding.assetCat ?? holding.assetConditional;
    const candidateEquity = assetCat === "EC" && payoffProfile === "Long";
    if (equitiesOnly && !candidateEquity) {
      if (!assetCat || !payoffProfile) throw new Error(`Unclassified N-PORT holding at row ${originalHoldings}`);
      excludedHoldings.push({ row: originalHoldings, name: issuerName ?? assetCat, assetCategory: assetCat, payoffProfile });
      return;
    }
    const validCusip = /^[0-9A-Z]{9}$/.test(cusip ?? "") && cusip !== "000000000" ? cusip : null;
    const validIsin = /^[A-Z]{2}[0-9A-Z]{9}[0-9]$/.test(isin ?? "") ? isin : null;
    const valueUsd = Number(valUSD);
    const fundWeightPct = Number(pctVal);
    if (!issuerName || !assetCat || !(validCusip || validIsin) || !Number.isFinite(valueUsd) || !Number.isFinite(fundWeightPct)) {
      throw new Error(`Incomplete N-PORT holding at row ${originalHoldings}`);
    }
    const securityId = validIsin ? `ISIN:${validIsin}` : `CUSIP:${validCusip}`;
    sourceOrder.set(securityId, originalHoldings);
    rows.push({
      securityId,
      cusip: validCusip, isin: validIsin, name: issuerName, issuerLei: lei && lei !== "N/A" ? lei : null,
      assetCategory: assetCat, valueUsd, fundWeightPct,
      disposition: candidateEquity ? "candidate-equity" : "non-equity",
    });
    if (ticker) filedTickers.set(securityId, ticker.trim());
    const balance = Number(holding.balance);
    if (holding.units === "NS" && holding.curCd === "USD" && holding.fairValLevel === "1" &&
        Number.isFinite(balance) && balance > 0 && valueUsd > 0) {
      levelOneUsdMarks.set(securityId, valueUsd / balance);
    }
  });
  parser.write(xml).close();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(period) || rows.length === 0) throw new Error("Missing N-PORT period or investments.");
  if (new Set(rows.map(({ securityId }) => securityId)).size !== rows.length) {
    throw new Error("N-PORT contains repeated security IDs. Resolve same-security lots before formation.");
  }
  return { roster: { period, originalHoldings, rows }, levelOneUsdMarks, filedTickers, sourceOrder, excludedHoldings };
}

export function readNportRoster(xml: string) {
  return readNportValuations(xml).roster;
}

if (import.meta.main) {
  const source = process.argv[2];
  if (!source) throw new Error("Provide a local N-PORT XML source.");
  const xml = readFileSync(source);
  const roster = readNportRoster(xml.toString("utf8"));
  console.log(JSON.stringify({ inputSha256: createHash("sha256").update(xml).digest("hex"), ...roster }, null, 2));
}
