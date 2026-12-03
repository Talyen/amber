import { growthScenarios, type GrowthScenarioInput, type GrowthScenarioSettings } from "./valuation-research-operating-growth-scenarios.ts";
import { incrementalMarginCapped, type IncrementalMarginInput, type IncrementalMarginRules } from "./valuation-research-operating-incremental-margin.ts";
import { median, operatingSignal } from "./valuation-research-operating-price-growth.ts";
import { operatingPricePeerGroups, operatingPricesForPeers, type FormationCompany, type FormationPriceInputs,
  type OperatingPriceSettings } from "./valuation-research-operating-price.ts";

export type ChallengerCompany = FormationCompany & GrowthScenarioInput & IncrementalMarginInput;
export type ChallengerSettings = {
  operating: OperatingPriceSettings;
  growthScenarios: GrowthScenarioSettings["growth"];
  incrementalMargin: Pick<IncrementalMarginRules, "minimumTwoYearSalesGrowth" | "minimumMatchedPeers">;
};

export function operatingChallengerForecasts(formation: FormationPriceInputs<ChallengerCompany>, day: string,
  horizons: readonly number[], settings: ChallengerSettings) {
  return operatingPricePeerGroups(formation).map(({ context, peers }) => {
    const baseline = operatingPricesForPeers(peers, horizons, settings.operating);
    const signals = peers.flatMap(row => {
      const signal = operatingSignal(row);
      return signal === null ? [] : [signal.growth];
    });
    const peerGrowth = signals.length >= 8 ? median(signals) : null;
    const scenario = growthScenarios(peers, day, horizons, peerGrowth, baseline, {
      growth: settings.growthScenarios, economics: settings.operating.growth, cap: settings.operating.cap,
    });
    const margin = incrementalMarginCapped(peers, day, horizons, baseline, {
      ...settings.incrementalMargin, ...settings.operating.growth, cap: settings.operating.cap,
    });
    const selected = peers.filter(row => row.forecastPeerContext === context).map(row => {
      const { securityId } = row;
      return {
        securityId,
        capped: baseline.get(securityId)!.map(price => price.capped),
        growthScenarios: scenario.forecasts.get(securityId)!,
        incrementalMargin: margin.get(securityId)!,
      };
    });
    const peerEvidence = {
      salesScenarios: scenario.comparablePeers,
      incrementalMargins: [...margin.values()].filter(entry => entry.incrementalMarginEvidence !== null).length,
    };
    return { context, selected, peerEvidence };
  });
}
