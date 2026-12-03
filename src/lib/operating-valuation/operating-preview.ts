import { horizonEvidence } from "./horizon-evidence.ts";
import { fiveYearOperatingCheck } from "./five-year-operating-check.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadDatedOperatingBook } from "./dated-operating-book.ts";
import { operatingPriceForecasts } from "./valuation-research-operating-price.ts";

const horizons = [3, 5, 7] as const;
type Method = "operatingLead" | "cappedBlend";
type Target = ReturnType<typeof horizonEvidence> & {
  years: typeof horizons[number];
  method: Method;
  futureUsdPerShare: number;
  currentEquivalentUsdPerShare: number;
  discountAtSnapshot: number;
  entryCeilingUsdPerShare: number;
};
type Company = { ticker: string; issuerId: string; securityId: string; name: string };
type Withheld = Company & { status: "withheld"; reason: string };
type Valued = Company & {
  status: "valued";
  formationPriceUsdPerShare: number;
  capitalizationUsd: number;
  filingAcceptedAt: string;
  filingPeriodEnd: string;
  provisional: boolean;
  targets: Target[];
  onFiveYearShortlist: boolean;
  fiveYearOperatingCheck: ReturnType<typeof fiveYearOperatingCheck>;
};

type FixtureReceipt = {
  formations: { date: string; formationInputsSha256: string; forecastSnapshotSha256: string }[];
};

type Qualification = {
  schemaVersion: number;
  formation: string;
  cutoffUtc: string;
  inputSha256: string;
  snapshotSha256: string;
  classSourceReceiptSha256: string;
  publicCaptureManifestSha256: string;
};

export function loadOperatingValuationPreview(directory: string, definitionsDirectory: string, qualificationSha256?: string) {
  const readDefinition = (name: string) => readFileSync(join(definitionsDirectory, name));
  const { inputs, book, inputSha256, settings } = loadDatedOperatingBook(
    join(directory, "formation-inputs.json"), join(directory, "forecasts.json"), readDefinition,
  );
  if (qualificationSha256 !== undefined) {
    assert.match(qualificationSha256, /^[a-f0-9]{64}$/, "Provide a valid qualification digest.");
    const bytes = readFileSync(join(directory, "qualification.json"));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), qualificationSha256, "The preview qualification digest differs.");
    const qualification = JSON.parse(bytes.toString("utf8")) as Qualification;
    const { sources } = inputs;
    assert.equal(qualification.schemaVersion, 1, "Unsupported preview qualification.");
    assert.ok([qualification.inputSha256, qualification.snapshotSha256, qualification.classSourceReceiptSha256,
      qualification.publicCaptureManifestSha256].every(digest => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)),
    "The qualification requires complete source digests.");
    assert.deepEqual([qualification.formation, qualification.cutoffUtc, qualification.inputSha256, qualification.snapshotSha256,
      qualification.classSourceReceiptSha256, qualification.publicCaptureManifestSha256],
    [inputs.formation, inputs.cutoffUtc, inputSha256, inputs.snapshotSha256,
      sources.classSourceReceiptSha256, sources.capture?.manifestSha256],
    "The qualification does not match the dated inputs and their sources.");
    const cutoff = Date.parse(inputs.cutoffUtc);
    assert.ok(Number.isFinite(cutoff) && cutoff <= Date.now() && inputs.cutoffUtc.startsWith(inputs.formation) &&
      sources.screenRegistration.formation === inputs.formation && sources.screenRegistration.cutoffUtc === inputs.cutoffUtc,
    "The qualification must identify the recorded completed close.");
  } else {
    const receipt = JSON.parse(readDefinition("operating-company-typescript-parity-receipt.json").toString("utf8")) as FixtureReceipt;
    const known = receipt.formations.find(formation => formation.date === inputs.formation);
    assert.ok(known && known.formationInputsSha256 === inputSha256 && known.forecastSnapshotSha256 === inputs.snapshotSha256,
      "The preview requires a verified dated operating valuation fixture.");
  }

  const rate = book.benchmarkRates[0];
  const prices = operatingPriceForecasts(inputs, horizons, settings);
  const withheld: Withheld[] = inputs.withheld.map(({ ticker, issuerId, securityId, name, reason }) =>
    ({ status: "withheld", ticker, issuerId, securityId, name, reason }));
  const valued: Valued[] = [];
  for (const company of book.companies) {
    const { ticker, issuerId, securityId, name } = company;
    const identity = { ticker, issuerId, securityId, name };
    if (!company.healthyGrowth) {
      withheld.push({ ...identity, status: "withheld", reason: "outside-healthy-growing-operating-universe" });
      continue;
    }

    const forecasts = prices.get(securityId);
    assert.ok(forecasts, `No forecast for ${securityId}.`);
    let onFiveYearShortlist = false;
    const targets = horizons.map((years, index): Target => {
      const series = forecasts[index];
      const blend = years > 3 ? series.capped : null;
      const target = blend ?? series.lead;
      const discountFactor = (1 + rate) ** years;
      const currentEquivalentUsdPerShare = target / discountFactor;
      const entry = target * (1 - book.discount) / discountFactor;
      assert.ok(Number.isFinite(target) && target > 0 && Number.isFinite(entry) && entry > 0);
      if (years === 5) onFiveYearShortlist = blend !== null && company.formationPrice <= entry;
      return {
        years, ...horizonEvidence(company.formationPrice, years), method: blend === null ? "operatingLead" : "cappedBlend",
        futureUsdPerShare: target, currentEquivalentUsdPerShare, entryCeilingUsdPerShare: entry,
        discountAtSnapshot: 1 - company.formationPrice / currentEquivalentUsdPerShare,
      };
    });
    valued.push({
      ...identity, status: "valued", targets, onFiveYearShortlist, fiveYearOperatingCheck: fiveYearOperatingCheck(company),
      formationPriceUsdPerShare: company.formationPrice, capitalizationUsd: company.marketCapitalizationProxy,
      provisional: company.sourceTier === "provisional-earnings-release", filingAcceptedAt: company.filing.acceptedAt,
      filingPeriodEnd: company.filing.periodEnd,
    });
  }

  return {
    formationSession: inputs.formation, cutoffUtc: inputs.cutoffUtc, inputSha256, snapshotSha256: inputs.snapshotSha256,
    benchmarkRate: rate, minimumDiscount: book.discount, coveredUniverse: book.coveredUniverse,
    valued: valued.toSorted((a, b) => b.capitalizationUsd - a.capitalizationUsd || a.securityId.localeCompare(b.securityId)),
    withheld,
  };
}
