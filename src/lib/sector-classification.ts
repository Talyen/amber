import reviewedRows from "../data/reviewed-sectors.json" with { type: "json" };

type SectorRule = readonly [from: number, to: number, sector: string];

const INDUSTRIALS = "Industrials & Materials";
const CONSUMER = "Consumer & Retail";
const ENERGY = "Energy & Utilities";
const HEALTHCARE = "Healthcare";
const MEDIA = "Media & Telecom";
const SEMICONDUCTORS = "Semiconductors";
const SOFTWARE = "Cloud & Software";
const FINTECH = "Fintech & Data";

/** SEC industry codes whose filers share a sector. Unlisted codes fall back to Industrials & Materials. */
const sectorRules: readonly SectorRule[] = [
  [100, 999, CONSUMER],
  [1221, 1389, ENERGY],
  [2000, 2399, CONSUMER],
  [2500, 2519, CONSUMER],
  [2700, 2749, MEDIA],
  [2833, 2836, HEALTHCARE],
  [2840, 2844, CONSUMER],
  [2900, 2999, ENERGY],
  [3000, 3029, CONSUMER],
  [3100, 3199, CONSUMER],
  [3533, 3533, ENERGY],
  [3559, 3559, SEMICONDUCTORS],
  [3570, 3570, SOFTWARE],
  [3571, 3571, CONSUMER],
  [3572, 3572, SEMICONDUCTORS],
  [3576, 3579, SOFTWARE],
  [3630, 3639, CONSUMER],
  [3651, 3652, CONSUMER],
  [3670, 3679, SEMICONDUCTORS],
  [3711, 3711, CONSUMER],
  [3714, 3716, CONSUMER],
  [3826, 3826, HEALTHCARE],
  [3827, 3827, SEMICONDUCTORS],
  [3841, 3851, HEALTHCARE],
  [3900, 3949, CONSUMER],
  [4400, 4400, CONSUMER],
  [4600, 4619, ENERGY],
  [4700, 4729, CONSUMER],
  [4800, 4899, MEDIA],
  [4900, 4949, ENERGY],
  [4960, 4991, ENERGY],
  [5047, 5047, HEALTHCARE],
  [5122, 5122, HEALTHCARE],
  [5130, 5159, CONSUMER],
  [5170, 5172, ENERGY],
  [5200, 5911, CONSUMER],
  [5912, 5912, HEALTHCARE],
  [5913, 5999, CONSUMER],
  // Health plans carry an insurance code but report medical costs, not float and spread income.
  [6324, 6324, HEALTHCARE],
  [6500, 6599, "Real Estate & REITs"],
  [6798, 6798, "Real Estate & REITs"],
  [6000, 6799, "Financials"],
  [7000, 7299, CONSUMER],
  [7310, 7319, MEDIA],
  [7320, 7329, FINTECH],
  [7370, 7379, SOFTWARE],
  [7800, 7929, MEDIA],
  [7930, 7999, CONSUMER],
  [8000, 8099, HEALTHCARE],
  [8200, 8299, CONSUMER],
  [8731, 8731, HEALTHCARE],
];

/** Codes that group unrelated businesses, such as 7389 (Visa and DoorDash). Only these accept a reviewed sector. */
export const MIXED_SIC_CODES: ReadonlySet<number> = new Set([
  2320, 2670, 2741, 2840, 3570, 3571, 3572, 3577, 3600, 3620, 3663, 3669, 3670, 3674, 3679, 3711, 3812, 3823, 3825,
  3829, 3841, 4700, 5065, 5200, 5961, 7340, 7370, 7374, 7380, 7389, 7990, 8700,
]);

const reviewedSectors = new Map(reviewedRows.map((row) => [row.cik, row]));

/** The sector for an SEC industry code, with a reviewed sector where the code is too broad to decide. */
export function sectorForCompany(cik: string, sic: number): string {
  const reviewed = MIXED_SIC_CODES.has(sic) ? reviewedSectors.get(cik.padStart(10, "0")) : undefined;
  return reviewed?.sector ?? sectorRules.find(([from, to]) => sic >= from && sic <= to)?.[2] ?? INDUSTRIALS;
}
