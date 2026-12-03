export function horizonEvidence(formationPrice: number, years: 3 | 5 | 7) {
  return {
    evidenceStatus: years === 7 ? "exploratory" as const : "developmentCandidate" as const,
    fixedGrowthBenchmarksUsdPerShare: {
      fixed8: formationPrice * 1.08 ** years,
      fixed10: formationPrice * 1.10 ** years,
    },
  };
}
