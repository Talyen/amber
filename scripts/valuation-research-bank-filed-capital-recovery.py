"""Recover dated consolidated CET1 evidence from frozen bank endpoint filings."""

import argparse
from collections import Counter, defaultdict
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
import json
from pathlib import Path
import re
import runpy


NIC = runpy.run_path(str(Path(__file__).with_name("valuation-research-bank-nic-capital.py")))
SOURCE, STRESS, PARENT = (NIC[key] for key in ("SOURCE", "STRESS", "PARENT"))
THOUSANDS = r"\$?\s?([\d,]+)"
PERCENT = r"(\d+\.\d+) ?%?"
ACTUAL = THOUSANDS + " " + PERCENT
TICKERS = {"BOH", "EFSC", "EWBC", "FFIN", "GBCI", "SFNC", "TBK", "TMP", "BOKF"}


def rounded_interval(bounds):
    return [str(value.quantize(Decimal("0.0001"), rounding=rounding))
            for value, rounding in zip(bounds, (ROUND_FLOOR, ROUND_CEILING))]


def filed_pairs(matches, requirements):
    cet1 = matches[-1]
    amount, ratio = PARENT.dollars(cet1[1]), Decimal(cet1[2])
    intervals = [PARENT.ratio_bounds(PARENT.dollars(found[1]), Decimal(found[2])) for found in matches]
    if requirements:
        intervals.append(PARENT.CREDIT.implied_rwa(requirements))
    bounds = max(low for low, _ in intervals), min(high for _, high in intervals)
    if bounds[0] >= bounds[1]:
        raise ValueError(f"Consolidated ratios do not imply a shared denominator: {cet1[0]}")
    return {"capitalUsdThousands": amount, "ratioPct": str(ratio), "riskWeightedAssetsUsdThousands": None,
            "riskWeightedAssetsIntervalUsdThousands": rounded_interval(bounds),
            "requirements": [{"amountUsdThousands": value, "ratioPct": str(pct)} for value, pct in requirements],
            "evidence": [found[0] for found in matches]}


def amounts_from_regulatory_table(ticker, caption, text):
    present = {
        "FFIN": (rf"As of {caption}: Amount Ratio Amount Ratio Amount Ratio ",
                 r" (?:to )?Risk-Weighted Assets: Consolidated", ("Total Capital", "Tier 1 Capital", "Common Equity Tier 1 Capital")),
        "TBK": (rf"Capitalized Under Prompt Corrective Action Provisions \(Dollars in thousands\) Amount Ratio "
                rf"Amount Ratio Amount Ratio As of {caption} ",
                r" \(to risk weighted assets\) Triumph (?:Bancorp|Financial), Inc\.",
                ("Total capital", "Tier 1 capital", "Common equity Tier 1 capital")),
        "TMP": (rf"summary of the Company[’']s capital ratios as of {caption}: Regulatory Capital Analysis "
                rf"{caption} .{{0,210}}?Amount Ratio Amount Ratio Amount Ratio ",
                r" \(to risk weighted assets\)", ("Total Capital", "Tier 1 Capital", "Tier 1 Common Equity")),
    }
    heading, suffix, labels = present[ticker]
    table = re.search(heading, text, re.I)
    if not table:
        return None
    region = text[table.end():table.end() + 1_050]
    rows = [PARENT.matches(region, label + suffix + " " + ACTUAL + " " + ACTUAL
                           + (r"(?: " + ACTUAL + r")?" if ticker != "TBK" else ""))
            for label in labels]
    requirements = [(PARENT.dollars(row[i]), Decimal(row[i + 1]))
                    for row in rows for i in range(3, len(row.groups()), 2) if row[i] is not None]
    disputed = []
    if ticker == "TMP" and caption == re.escape("June 30, 2020"):
        disputed = [(232_515, Decimal("6.50"))]
    if ticker == "TBK" and caption == re.escape("December 31, 2020"):
        disputed = [(440_087, Decimal("8.0")), (329_196, Decimal("6.0")), (248_254, Decimal("4.5"))]
    if not set(disputed) <= set(requirements):
        raise ValueError(f"A registered threshold dispute changed in {ticker} on {caption}")
    result = filed_pairs(rows, [entry for entry in requirements if entry not in disputed])
    if disputed:
        result["disputedRequirements"] = [{"amountUsdThousands": amount, "ratioPct": str(pct)}
                                          for amount, pct in disputed]
    return result


def consolidated_capital(ticker, period, text):
    day = PARENT.disclosed_date(period)
    caption = re.escape(day)
    if ticker in {"FFIN", "TBK", "TMP"}:
        return amounts_from_regulatory_table(ticker, caption, text)
    if ticker == "GBCI" and period.endswith("-12-31"):
        return PARENT.filing_capital(ticker, period, text)
    if ticker == "BOH" and period == "2019-12-31":
        row = PARENT.matches(text, rf"Company Bank As of {caption} Shareholders[’'] Equity .{{0,55}}?"
                             + r"Common Equity Tier 1 Capital " + THOUSANDS
                             + r".{0,120}?Common Equity Tier 1 Capital Ratio \d+\.\d+ ?% " + PERCENT)
        rwa = PARENT.matches(text, r"Common Equity Tier 1 Capital " + re.escape(row[1])
                             + r".{0,500}?(?<!to )Risk-Weighted Assets " + THOUSANDS)
        amount, ratio, denominator = PARENT.dollars(row[1]), Decimal(row[2]), PARENT.dollars(rwa[1])
        if not PARENT.rounding_agrees(PARENT.decimal_ratio(amount, denominator), ratio):
            raise ValueError("Bank of Hawaii's original capital evidence does not reconcile")
        return {"capitalUsdThousands": amount, "ratioPct": str(ratio), "riskWeightedAssetsUsdThousands": denominator,
                "riskWeightedAssetsIntervalUsdThousands": None, "evidence": [row[0], rwa[0]]}

    ratio_only = {"capitalUsdThousands": None, "riskWeightedAssetsUsdThousands": None,
                  "riskWeightedAssetsIntervalUsdThousands": None}
    if ticker == "EFSC":
        heading = rf"The following table summarizes the Company[’']s various capital ratios"
        if dated := re.search(heading + rf" at the dates indicated: \(in thousands\) {caption} ", text, re.I):
            table = re.split(r"The following table summarizes the Bank[’']s", text[dated.end():dated.end() + 1_250],
                             maxsplit=1, flags=re.I)[0]
            rows = [PARENT.matches(table, label + r" to risk-weighted assets " + PERCENT)
                    for label in ("Total capital", "Tier 1 capital", "Common equity tier 1 capital")]
            amounts = [PARENT.matches(table, label + " " + THOUSANDS) for label in
                       ("Total risk-based capital", "Tier 1 capital", "Common equity tier 1 capital")]
            intervals = [PARENT.ratio_bounds(PARENT.dollars(amount[1]), Decimal(ratio[1]))
                         for amount, ratio in zip(amounts, rows)]
            bounds = max(low for low, _ in intervals), min(high for _, high in intervals)
            if bounds[0] >= bounds[1]:
                raise ValueError("Enterprise reported incompatible parent capital pairs")
            return {**ratio_only, "capitalUsdThousands": PARENT.dollars(amounts[-1][1]), "ratioPct": rows[-1][1],
                    "riskWeightedAssetsIntervalUsdThousands": rounded_interval(bounds),
                    "evidence": [found[0] for found in [*rows, *amounts]]}
        if dated := re.search(heading + rf": {caption} .{{0,160}}?EFSC Bank EFSC Bank .{{0,200}}?"
                              + r"Common Equity Tier 1 Capital to Risk Weighted Assets " + PERCENT, text, re.I):
            return {**ratio_only, "ratioPct": dated[1], "evidence": [dated[0]]}
    if ticker == "SFNC":
        if heading := re.search(rf"risk-based capital ratios at {caption} and .{{0,65}}?"
                                r"are presented in Table \d+ below: Table \d+: Risk-Based Capital ", text, re.I):
            section = text[heading.end():heading.end() + 1_800]
            ratio = PARENT.matches(section, r"Ratios at end of period: Common equity Tier 1 ratio \(CET1\) " + PERCENT)
            rwa = PARENT.matches(section, r"Risk weighted assets " + THOUSANDS)
            tier1 = PARENT.matches(section, r"Total Tier 1 capital " + THOUSANDS)
            return {**ratio_only, "ratioPct": ratio[1], "riskWeightedAssetsUsdThousands": PARENT.dollars(rwa[1]),
                    "reportedTierOneUsdThousands": PARENT.dollars(tier1[1]),
                    "evidence": [heading[0], *(found[0] for found in (ratio, rwa, tier1))]}
    if ticker == "EWBC":
        company_first = (rf"Basel III Capital Rules {caption} .{{0,180}}? Company (?:East West )?Bank Company (?:East West )?Bank"
                         rf" .{{0,170}}?Risk-based capital ratios: (?:CET ?1 capital|Common Equity Tier 1 \([“”\"]CET1[“”\"]\) capital)"
                         rf"(?: \(\d+\))? {PERCENT}")
        if ratio := re.search(company_first, text, re.I):
            risk = re.search(rf"Total risk-weighted assets were \$(\d+\.\d+) billion as of {caption}", text, re.I)
            result = {**ratio_only, "ratioPct": ratio[1], "evidence": [ratio[0]]}
            if risk:
                printed = Decimal(risk[1])
                half = PARENT.precision(printed) / 2
                result["riskWeightedAssetsIntervalUsdThousands"] = rounded_interval(
                    ((printed - half) * 1_000_000, (printed + half) * 1_000_000))
                result["evidence"].append(risk[0])
            return result
    if ticker == "BOKF":
        if ratio := re.search(rf"The common equity Tier 1 capital ratio at {caption},? was {PERCENT}"
                              r"(?: percent|%)?\. Other regulatory capital ratios "
                              r"(?:were|include the) Tier 1 capital ratio", text, re.I):
            return {**ratio_only, "ratioPct": ratio[1], "evidence": [ratio[0]]}
    return None


def sensitivity(evidence, loans):
    if evidence["capitalUsdThousands"] is not None:
        return STRESS.sensitivities(evidence, PARENT.CET1, loans)
    rwa = evidence["riskWeightedAssetsUsdThousands"]
    interval = evidence["riskWeightedAssetsIntervalUsdThousands"]
    if rwa is None and interval is None:
        return None
    left, right = (Decimal(rwa), Decimal(rwa)) if rwa is not None else map(Decimal, interval)
    printed = Decimal(evidence["ratioPct"])
    half = PARENT.precision(printed) / 2
    low, high = printed - half, printed + half
    if tier1 := evidence.get("reportedTierOneUsdThousands"):
        high = min(high, PARENT.decimal_ratio(Decimal(tier1) + Decimal("0.5"), left))
    if not 0 < low <= high or not 0 < left <= right or loans <= 0:
        raise ValueError("Invalid capital interval implied by the original filing")
    scenarios = []
    for shock in PARENT.CREDIT.SHOCK_BPS:
        loss = Decimal(str(loans)) * shock / 10_000
        scenarios.append({"lossBasisPointsOfGrossLoans": shock, "lossUsdThousands": format(loss.normalize(), "f"),
                          "remainingCet1RatioPctInterval": rounded_interval(
                              (low - PARENT.decimal_ratio(loss, left), high - PARENT.decimal_ratio(loss, right)))})
    return {"status": "bounded-filed-ratio-and-denominator", "scenarios": scenarios}


def replay():
    hashes = {}

    def load(name):
        value, hashes[name] = SOURCE.receipt(name)
        return value, hashes[name]

    supplement, _ = load(NIC["ANNUAL_SUPPLEMENT"])
    updates = {NIC["key"](row): row for row in json.loads(SOURCE.archived(supplement["detail"]))}
    nic_receipt, _ = load("bank-nic-capital-receipt")
    if nic_receipt["dependencySha256"][NIC["ANNUAL_SUPPLEMENT"]] != hashes[NIC["ANNUAL_SUPPLEMENT"]]:
        raise ValueError("The 2025 archive uses a different filing supplement")
    retrospective_targets = {(row["cohort"], row["decisionAt"], row["cik"], row["rssd"], row["period"]): row
                             for row in json.loads(SOURCE.archived(nic_receipt["detail"]))}
    histories, counts, results = defaultdict(dict), Counter(), []
    for cohort, endpoint, original, loans, archive in NIC["bank_endpoints"](load):
        decision, cik, rssd, sleeve, period = NIC["key"](endpoint)
        ticker, filing = endpoint["ticker"], endpoint["filing"]
        history = histories[cohort, decision, cik]
        if sleeve in history or filing["periodEnd"] != period:
            raise ValueError("Expected exactly one bank filing per history endpoint")
        if sleeve == "formation" and not PARENT.before_decision(filing, decision):
            raise ValueError("A bank filing was unavailable when the portfolio formed")
        if sleeve == "target" and NIC["time"](filing["acceptedAt"]) <= NIC["time"](decision):
            raise ValueError("A bank outcome leaked into the formation information")

        previous = endpoint["sensitivity"]
        if (annual := updates.get(NIC["key"](endpoint))) and annual["originalParentCapital"]:
            original, previous = annual["originalParentCapital"], annual["sensitivity"]
        baseline = "scenarios" in previous
        retrospective = retrospective_targets.get((cohort, decision, cik, rssd, period)) if sleeve == "target" else None
        if retrospective and retrospective["secTargetFiling"] != filing:
            raise ValueError("The retrospective capital evidence uses a different target filing")
        history[sleeve] = {"originalBefore": baseline, "originalAfter": baseline, "archive2025": bool(retrospective)}
        if baseline or endpoint["regime"] != PARENT.CET1 or ticker not in TICKERS:
            continue
        raw = SOURCE.archived(endpoint["compressedSha256"])
        if SOURCE.digest(raw) != endpoint["originalSha256"]:
            raise ValueError(f"Archived original changed for {filing['accession']}")
        text = re.sub(r"\s+", " ", " ".join(SOURCE.NOTES.visible_blocks(raw)).replace("\u200b", ""))
        evidence = consolidated_capital(ticker, period, text)
        if not evidence:
            continue
        measured = sensitivity(evidence, loans["loansBeforeAllowanceUsdThousands"])
        has_sensitivity = measured is not None and "scenarios" in measured
        history[sleeve]["originalAfter"] = has_sensitivity
        counts[f"{sleeve}RatiosRecovered"] += original["ratioPct"] is None
        counts[f"{sleeve}SensitivitiesRecovered"] += has_sensitivity
        comparison = retrospective["archivedCapital"] if retrospective else archive
        difference = PARENT.compare(comparison, evidence) if comparison else None
        counts["differencesFromRetrospectiveArchive"] += bool(difference)
        results.append({"cohort": cohort, "decisionAt": decision, "cik": cik, "rssd": rssd, "sleeve": sleeve,
                        "period": period, "ticker": ticker, "originalFiling": filing,
                        "publicByFormation": sleeve == "formation", "capitalEvidence": evidence,
                        "capitalSensitivity": measured, "retrospectiveCapitalDifference": difference,
                        "retrospectiveCapitalSource": ("NIC-2025" if retrospective else "Chicago-Fed" if archive else None),
                        "loansBeforeAllowanceUsdThousands": loans["loansBeforeAllowanceUsdThousands"]})
    formations = defaultdict(Counter)
    for (_, decision, _), history in histories.items():
        if set(history) != {"formation", "target"}:
            raise ValueError("A frozen bank history is missing its paired endpoint")
        formation, target = history["formation"], history["target"]
        counts["originalFilingPairsBeforeRecovery"] += formation["originalBefore"] and target["originalBefore"]
        paired = formation["originalAfter"] and target["originalAfter"]
        counts["originalFilingPairsAfterRecovery"] += paired
        counts["additional2025TargetSensitivitiesOnArchiveBasis"] += target["archive2025"] and not target["originalAfter"]
        counts["pairsWithOriginalFormationAndOriginalOr2025ArchiveTarget"] += (
            formation["originalAfter"] and (target["originalAfter"] or target["archive2025"]))
        formations[decision]["matchedBankHistories"] += 1
        formations[decision]["formationSensitivityFromOriginal"] += formation["originalAfter"]
        formations[decision]["pairedSensitivitiesFromOriginals"] += paired
    counts["historiesReviewed"] = len(histories)
    if counts["historiesReviewed"] * 2 != supplement["counts"]["totalEndpointsAcrossCohorts"]:
        raise ValueError("Consolidated capital recovery dropped a frozen endpoint")
    counts["totalEndpointsWithOriginalParentRatios"] = (
        supplement["counts"]["totalEndpointsWithOriginalParentRatios"] + counts["formationRatiosRecovered"]
        + counts["targetRatiosRecovered"])
    return {"schemaVersion": 1, "mode": "original-bank-capital-and-sensitivity-recovery",
            "dependencySha256": hashes, "counts": dict(counts),
            "formations": [{"decisionAt": date, **formations[date]} for date in sorted(formations)],
            "policy": "Read dated parent capital disclosures from the frozen original SEC filings. "
                      "For amounts reported without risk-weighted assets, intersect the intervals implied by "
                      "reported ratios and fixed supervisory thresholds. Preserve rounding bounds when only ratios "
                      "and risk-weighted assets are printed. Use the consolidated held-for-investment loan exposure "
                      "in the same original filing. Compare retrospective archives separately.",
            "detail": SOURCE.store(results)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = replay()
    with args.output.open("x") as handle:
        handle.write(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
