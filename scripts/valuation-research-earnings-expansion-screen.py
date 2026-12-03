"""Screen sustained above-peer earnings growth using the frozen filing signals."""

import argparse
import itertools
import json
import math
import runpy
import statistics
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILING_MODEL = runpy.run_path(str(ROOT / "scripts/valuation-research-earnings-power.py"))


def comparable_samples(windows, forecasts, later_sources):
    read = FILING_MODEL["parse"]
    payload = read(windows)
    fixed = read(forecasts)
    assert FILING_MODEL["digest"](windows.read_bytes()) == fixed["rosterPacketSha256"]
    assert len(payload["windows"]) == len(fixed["formations"])
    for data, window in zip(payload["windows"], fixed["formations"]):
        assert data["formation"] == window["formation"]
        outcomes = FILING_MODEL["later_marks"](data["roster"], later_sources) if data["formation"] == "2023-09-29" else {
            row["issuerId"]: row["observed"] for row in data["roster"]}
        rows = []
        for row in window["issuers"]:
            measured = outcomes.get(row["issuerId"])
            if measured is None:
                continue
            signal = row["signals"]
            relative = tuple(signal[key] - window["center"][key] if signal else 0
                             for key in ("revenueGrowth", "marginGrowth"))
            rows.append((row["ticker"], row["marketCap"], measured / row["formationClose"], *relative))
        yield data["formation"], data["horizon"], rows


def parameters():
    for r, m, d, t in itertools.product(range(9), range(9), range(8), range(11)):
        yield r / 8, m / 16, d / 8, t / 40


def expansion_increment(revenue, margin, terms):
    revenue_weight, margin_weight, _, threshold = terms
    return max(0, revenue_weight * revenue + margin_weight * margin - threshold)


def adjusted_factor(increment, horizon, persistence):
    years = sum(persistence ** annual for annual in range(horizon))
    return 1.10 ** horizon * math.exp(increment * years)


def evaluate(samples, terms, group="all"):
    _, _, persistence, _ = terms
    values = []
    affected = []
    for _, horizon, matched in samples:
        biggest = max(row[1] for row in matched)
        rows = matched if group == "all" else [row for row in matched if (
            row[1] != biggest if group == "withoutLargest" else row[0] not in {"NVDA", "GOOGL"})]
        cap = sum(row[1] for row in rows)
        errors = []
        changes = 0
        for _, weight, actual, growth, margin_growth in rows:
            increment = expansion_increment(growth, margin_growth, terms)
            changes += increment > 0
            errors.append(weight * abs(adjusted_factor(increment, horizon, persistence) - actual))
        values.append(sum(errors) * 100 / cap)
        affected.append(changes)
    return values, affected


def build(windows, forecasts, sources):
    samples = list(comparable_samples(windows, forecasts, sources))
    development = samples[:-1]
    assert samples[-1][0] == "2023-09-29"
    evaluated = []
    for settings in parameters():
        errors, affected = evaluate(development, settings)
        if sum(affected) == 0:
            continue
        evaluated.append((statistics.fmean(errors), settings))
    # The later September prices are omitted when choosing the grid setting.
    _, choice = min(evaluated)
    # A separately rounded revenue-only variant avoids selecting a margin effect.
    _, revenue_only = min(item for item in evaluated if item[1][1] == 0)

    def describe(settings):
        revenue, margin, persistence, threshold = settings
        primary, counts = evaluate(samples, settings)
        return {"settings": {"revenueWeight": revenue, "marginWeight": margin,
                             "annualPersistence": persistence, "annualLogThreshold": threshold},
                "maePp": primary, "changedIssuers": counts, "fitMeanMaePp": statistics.fmean(primary[:-1]),
                "allMeanMaePp": statistics.fmean(primary),
                "withoutLargestMaePp": evaluate(samples, settings, "withoutLargest")[0],
                "withoutNvidiaAndAlphabetMaePp": evaluate(samples, settings, "withoutNvidiaAndAlphabet")[0]}

    return {"role": "exploratory-earnings-expansion-screen",
            "forecastSha256": FILING_MODEL["digest"](forecasts.read_bytes()), "formationOrder": [w[0] for w in samples],
            "settingsTested": sum(1 for _ in parameters()), "settingsChangingAFitRow": len(evaluated),
            "control": describe((0, 0, 0, 0)), "selectedOnEarlierFour": describe(choice),
            "revenueOnlySelectedOnEarlierFour": describe(revenue_only),
            "limitation": "The asymmetric design was proposed after reviewing the later outcome. That formation was omitted from coefficient fitting but was already known in design; all comparisons are development evidence."}


def freeze(forecasts, screen):
    original = FILING_MODEL["parse"](forecasts)
    experiment = FILING_MODEL["parse"](screen)
    assert FILING_MODEL["digest"](forecasts.read_bytes()) == experiment["forecastSha256"]
    candidates = {}
    for name in ("selectedOnEarlierFour", "revenueOnlySelectedOnEarlierFour"):
        settings = experiment[name]["settings"]
        terms = tuple(settings[key] for key in ("revenueWeight", "marginWeight", "annualPersistence", "annualLogThreshold"))
        output = []
        for window in original["formations"]:
            issued = []
            for issuer in window["issuers"]:
                signal = issuer["signals"]
                relative = (signal[key] - window["center"][key] if signal else 0 for key in ("revenueGrowth", "marginGrowth"))
                increment = expansion_increment(*relative, terms)
                prices = {str(h): issuer["formationClose"] * adjusted_factor(increment, h, settings["annualPersistence"]) for h in (3, 5, 7)}
                issued.append({"ticker": issuer["ticker"], "issuerId": issuer["issuerId"], "increment": increment, "fairValue": prices})
            output.append({"formation": window["formation"], "forecasts": issued})
        candidates[name] = {"settings": settings, "formations": output}
    return {"role": "development-earnings-expansion-forecasts", "modelScreenSha256": FILING_MODEL["digest"](screen.read_bytes()),
            "sourceForecastSha256": experiment["forecastSha256"], "candidates": candidates}



if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="operation", required=True)
    score = sub.add_parser("screen")
    score.add_argument("windows", type=Path)
    score.add_argument("forecasts", type=Path)
    score.add_argument("later_sources", type=Path)
    forecast = sub.add_parser("freeze")
    forecast.add_argument("forecasts", type=Path)
    forecast.add_argument("screen", type=Path)
    args = parser.parse_args()
    result = build(args.windows, args.forecasts, args.later_sources) if args.operation == "screen" else freeze(args.forecasts, args.screen)
    print(json.dumps(result, indent=2))
