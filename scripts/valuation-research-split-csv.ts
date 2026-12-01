import { isDate } from "./valuation-research-time.ts";

export type ArchiveSplit = { act_symbol: string; ex_date: string; to_factor: string; for_factor: string };

export function readDoltSplitCsv(bytes: Buffer): ArchiveSplit[] {
  const [header, ...lines] = bytes.toString("utf8").trim().split(/\r?\n/);
  if (header !== "act_symbol,ex_date,to_factor,for_factor" || !lines.length) throw new Error("Invalid split CSV header.");
  const keys = new Set<string>();
  return lines.map((line) => {
    const [act_symbol, ex_date, to_factor, for_factor, extra] = line.split(",");
    const key = `${act_symbol}/${ex_date}`;
    if (extra !== undefined || !/^[A-Z0-9.-]+$/.test(act_symbol) || !isDate(ex_date) || keys.has(key) ||
        !to_factor || !for_factor || !Number.isFinite(Number(to_factor)) || !Number.isFinite(Number(for_factor)) ||
        Number(to_factor) < 0 || Number(for_factor) < 0) throw new Error(`Invalid split CSV row: ${key}`);
    keys.add(key);
    return { act_symbol, ex_date, to_factor, for_factor };
  });
}

export function isSplitBasisSignal({ to_factor, for_factor }: ArchiveSplit) {
  return Number(to_factor) === 0 || Number(for_factor) === 0 || Number(to_factor) !== Number(for_factor);
}
