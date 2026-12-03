"""Compare equal ranks of company size and relative valuation at the same shortlist budgets."""

import argparse
from itertools import groupby
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
CAPITAL = runpy.run_path(str(HERE / "valuation-research-capital-upside-shortlist.py"))
TRIAGE = runpy.run_path(str(HERE / "valuation-research-shortlist-stress-triage.py"))
RANK = CAPITAL["RANKING"]
RESEARCH, PINNED = CAPITAL["RESEARCH"], CAPITAL["pinned"]
REGISTER = RESEARCH / "fair-value-size-rank-blend-registration.json"
LEAD, CAPPED, SIZE = "upsideProtected", CAPITAL["CAPPED"], CAPITAL["SIZE"]
PRIMARY, ALTERNATIVE = "leadAndSizeMidrank", "cappedAndSizeMidrank"
METHODS = (*CAPITAL["METHODS"], PRIMARY, ALTERNATIVE)
PANELS = ("modernFiveYear", "modernFiveYearAbove50B", "december2000FiveYear", "legacyFiveYearFundWeights")


def percentiles(rows, value):
    ranked = sorted(rows, key=value)
    result = {}
    first = 0
    for _, group in groupby(ranked, key=value):
        matching = list(group)
        position = (first + len(matching) / 2) / len(ranked)
        for row in matching:
            result[row["issuerId"]] = position
        first += len(matching)
    return result


def rank_forecasts(rows):
    size = percentiles(rows, lambda row: row["weight"])
    ranked = {m: percentiles(rows, lambda row: round(row["forecasts"][m], 12)) for m in (LEAD, CAPPED)}
    return [row | {"forecasts": row["forecasts"] | {
        name: (ranked[method][row["issuerId"]] + size[row["issuerId"]]) / 2
        for name, method in ((PRIMARY, LEAD), (ALTERNATIVE, CAPPED))}} for row in rows]


def report(groups, rate, discount, years, qualify):
    minimum = (1 + rate) ** years / (1 - discount)
    totals = {m: {"verifiedWinners": 0, "unresolvedPicks": 0, "qualifiedPicks": 0,
                  "qualifiedWinners": 0, "gain": 0.0} for m in METHODS}
    bounds = {m: {control: [0, 0] for control in (LEAD, SIZE, CAPPED)} for m in (PRIMARY, ALTERNATIVE)}
    eligible_gain = 0.0
    budget = qualified = 0
    for all_rows in groups.values():
        base = {r["issuerId"] for r in all_rows if r["forecasts"][CAPPED] >= minimum}
        qualified += len(base)
        count = (len(base) + 1) // 2 if qualify else len(base)
        if not count:
            if not qualify:
                eligible_gain += sum(v for v in CAPITAL["realized_contributions"](all_rows, discount).values()
                                     if v is not None)
            continue
        rows = rank_forecasts([r for r in all_rows if not qualify or r["issuerId"] in base])
        contribution = CAPITAL["realized_contributions"](all_rows, discount)
        eligible = {r["issuerId"] for r in rows}
        unknown = {name for name, value in contribution.items() if value is None and name in eligible}
        winners = {name for name, value in contribution.items() if value and name in eligible}
        eligible_gain += sum(contribution[name] for name in sorted(winners))
        picks = {m: (base if m == CAPPED and not qualify else RANK["rank_names"](rows, m, SIZE, count)) for m in METHODS}
        budget += count
        for method, selected in picks.items():
            totals[method]["verifiedWinners"] += len(selected & winners)
            totals[method]["unresolvedPicks"] += len(selected & unknown)
            totals[method]["qualifiedPicks"] += len(selected & base)
            totals[method]["qualifiedWinners"] += len(selected & base & winners)
            totals[method]["gain"] += sum(contribution[name] for name in sorted(selected & winners))
        for method, comparisons in bounds.items():
            for control, current in comparisons.items():
                delta = TRIAGE["paired_hits"](picks[method], picks[control], winners, unknown)
                comparisons[control] = [a + b for a, b in zip(current, delta, strict=True)]
    for values in totals.values():
        gains = values.pop("gain")
        values["observedGainCapture"] = gains / eligible_gain if eligible_gain else None
    return {"picksPerMethod": budget, "eligibleDiscountCalls": qualified, "methods": totals,
            "pairedWinDifferenceBounds": bounds}


def decision(primary, alternate_size):
    full, reduced = primary["allEligible"], primary["withoutLargest"]
    baseline = full["methods"]
    fewer = reduced["methods"]
    selected, trimmed = baseline[PRIMARY], fewer[PRIMARY]
    def gain(metrics):
        return metrics["observedGainCapture"] or 0.0

    checks = {control: {"moreVerifiedWinners": selected["verifiedWinners"] > baseline[control]["verifiedWinners"],
                        "atLeastAsMuchObservedGain": gain(selected) >= gain(baseline[control]),
                        "favorableMissingPriceBound": full["pairedWinDifferenceBounds"][PRIMARY][control][0] > 0}
              for control in (LEAD, SIZE)}
    secondary = alternate_size["allEligible"]["methods"]
    checks["sensitivity"] = {
        "positiveEdgeWithoutLargest": trimmed["verifiedWinners"] > fewer[SIZE]["verifiedWinners"]
        or gain(trimmed) > gain(fewer[SIZE]),
        "atLeastAsManyWinnersAt50B": secondary[PRIMARY]["verifiedWinners"] >= secondary[SIZE]["verifiedWinners"],
    }
    return {"checks": checks, "passes": all(all(result.values()) for result in checks.values())}


def run(panel_path):
    raw = REGISTER.read_bytes()
    rules = json.loads(raw)
    inputs = {name: PINNED(RESEARCH / name, pin) for name, pin in rules["inputs"].items()}
    digest = inputs["fair-value-company-sweep-receipt.json"]["objects"]["panels.json"]
    panels = PINNED(panel_path, digest)["panels"]
    ref = inputs["fair-value-undervaluation-registration.json"]
    rate, discount = ref["benchmarkRates"][0], ref["minimumDiscount"]
    history = {}
    for name in PANELS:
        panel = panels[name]
        assert panel["horizon"] == 5
        groups = [CAPITAL["prepare"](panel, rate, remove) for remove in (False, True)]
        history[name] = {scope: {sample: report(rows, rate, discount, panel["horizon"], qualify)
                                  for sample, rows in zip(("allEligible", "withoutLargest"), groups, strict=True)}
                         for scope, qualify in (("equalBudget", False), ("withinDiscountCalls", True))}
    return {"registrationSha256": CAPITAL["sha256"](raw).hexdigest(), "developmentPackSha256": digest,
            "history": history, "decisions": {scope: decision(history["modernFiveYear"][scope], history["modernFiveYearAbove50B"][scope])
                                               for scope in ("equalBudget", "withinDiscountCalls")}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("panels", type=Path)
    print(json.dumps(run(parser.parse_args().panels), indent=2, sort_keys=True, allow_nan=False))
