"""Reconcile original consolidated Tier 1 risk calculations before Basel III."""

import argparse
from collections import Counter, defaultdict
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


NIC = runpy.run_path(str(Path(__file__).with_name("valuation-research-bank-nic-capital.py")))
FILED = runpy.run_path(str(Path(__file__).with_name("valuation-research-bank-filed-capital-recovery.py")))
SOURCE, PARENT, STRESS = (NIC[name] for name in ("SOURCE", "PARENT", "STRESS"))
AMOUNT = r"\$?\s?([\d,]+)"
RATE = r"(\d+\.\d+) ?%?"
RULE = "https://www.federalreserve.gov/newsevents/pressreleases/bcreg20130702a.htm"


def supplements(ticker, period, text):
    """Read the current-period parent column, excluding charter and leverage measures."""
    day = re.escape(PARENT.disclosed_date(period))
    heading = {
        "SNV": rf"Other items [\d, ()]+ Tier 1 capital {AMOUNT} .{{0,560}}?Total risk-weighted assets "
               + AMOUNT + r" [\d, ]+ Tier 1 capital ratio " + RATE,
        "CVBF": rf"{day} .{{0,630}}?CVB Financial Corp\. Consolidated Citizens Business Bank .{{0,185}}?"
                r"Tier 1 risk-based capital ratio 4\.00 % 6\.00 % " + RATE,
        "WABC": rf"regulatory capital to risk-adjusted assets for the Company on the dates indicated: "
                rf".{{0,70}}? At {day.split(',')[0]}, .{{0,140}}? Tier I Capital {RATE}",
        "WTFC": rf"for a bank holding company: {day} .{{0,130}}?Tier 1 capital to risk-weighted assets {RATE}",
        "EWBC": rf"{day},? .{{0,190}}? Bancorp Bank Requirements Requirements Total Capital \(to Risk-Weighted Assets\) "
                rf".{{0,90}}?Tier 1 Capital \(to Risk-Weighted Assets\) {RATE}",
        "FMBI": r"Company regulatory capital ratios \(1\): Total capital to risk-weighted assets .{0,90}?"
                r"Tier 1 capital to risk-weighted assets " + RATE + r".{0,850}? Tangible assets "
                + AMOUNT + r" " + AMOUNT + r" Risk-weighted assets " + AMOUNT,
    }[ticker]
    found = PARENT.matches(text, heading)
    amount = rwa = interval = None
    if ticker == "SNV":
        amount, rwa, rate = PARENT.dollars(found[1]), PARENT.dollars(found[2]), found[3]
    else:
        rate = found[1]
    evidence = [found[0]]
    if ticker == "FMBI":
        rwa = PARENT.dollars(found[4])
    if ticker == "CVBF" and period == "2014-12-31":
        table = PARENT.matches(text, r"December 31, 2014: Total Capital \(to Risk- Weighted Assets\) Company "
                              + AMOUNT + r" " + RATE + r" " + AMOUNT + r" ³ 8\.00 % N/A Bank .{0,150}?"
                              r"Tier I Capital \(to Risk- Weighted Assets\) Company "
                              + AMOUNT + r" " + RATE + r" " + AMOUNT + r" ³ 4\.00 %")
        amount = PARENT.dollars(table[4])
        if rate != table[5]:
            raise ValueError("CVB's quarterly ratio and annual capital table disagree")
        threshold = PARENT.CREDIT.implied_rwa([(PARENT.dollars(table[3]), Decimal("8")),
                                              (PARENT.dollars(table[6]), Decimal("4"))])
        rounded = PARENT.ratio_bounds(amount, Decimal(rate))
        interval = FILED["rounded_interval"]((max(threshold[0], rounded[0]), min(threshold[1], rounded[1])))
        evidence.append(table[0])
    return {"capitalUsdThousands": amount, "ratioPct": rate, "riskWeightedAssetsUsdThousands": rwa,
            "riskWeightedAssetsIntervalUsdThousands": interval, "evidence": evidence}


def synovus_bridge(text):
    found = PARENT.matches(text, r"Tier 1 common equity \(Basel I\) " + AMOUNT
                           + r" Add: Adjustment related to capital components " + AMOUNT
                           + r" Estimated (?:Tier 1 common equity|common equity Tier 1) under final Basel III rules without AOCI "
                           + AMOUNT + r" Estimated risk-weighted assets under final Basel III rules " + AMOUNT
                           + r" Estimated (?:Tier 1 common equity|common equity Tier 1) ratio under Basel III rules "
                           + r"(?:\(on a fully phased-in basis\) )?" + RATE)
    prior, change, estimate, rwa = map(PARENT.dollars, found.groups()[:4])
    if prior + change != estimate or not PARENT.rounding_agrees(PARENT.decimal_ratio(estimate, rwa), Decimal(found[5])):
        raise ValueError("Synovus filed estimated Basel III capital bridge does not reconcile")
    return {"predecessorTierOneCommonEquityUsdThousands": prior, "capitalAdjustmentUsdThousands": change,
            "capitalUsdThousands": estimate, "ratioPct": found[5], "riskWeightedAssetsUsdThousands": rwa,
            "riskWeightedAssetsIntervalUsdThousands": None, "evidence": [found[0]], "excludesAoci": True}


def sensitivity(original, loans):
    amount = original["capitalUsdThousands"]
    rwa = original["riskWeightedAssetsUsdThousands"]
    if rwa is not None and amount is not None and not PARENT.rounding_agrees(
            PARENT.decimal_ratio(amount, rwa), Decimal(original["ratioPct"])):
        raise ValueError("Exact parent numerator and denominator do not reproduce the filed ratio")
    result = FILED["sensitivity"](original, loans)
    if not result:
        return None
    # The shared arithmetic uses a CET1 label. The predecessor ratio has its own reporting field.
    for scenario in result["scenarios"]:
        for name in tuple(scenario):
            if "Cet1" in name:
                scenario[name.replace("Cet1", "TierOne")] = scenario.pop(name)
    return result


def replay():
    dependencies = {}

    def load(name):
        receipt, dependencies[name] = SOURCE.receipt(name)
        return receipt, dependencies[name]

    rows, counts, formations = [], Counter(), defaultdict(Counter)
    for cohort, endpoint, base, loans, archive in NIC["bank_endpoints"](load):
        if endpoint["regime"] != PARENT.LEGACY:
            continue
        decision, cik, rssd, sleeve, period = NIC["key"](endpoint)
        filing, ticker = endpoint["filing"], endpoint["ticker"]
        if (sleeve != "formation" or filing["periodEnd"] != period
                or not PARENT.before_decision(filing, decision)):
            raise ValueError("The predecessor filing must have been available before formation")
        capital = base
        bridge = None
        if base["capitalUsdThousands"] is None or ticker == "SNV":
            raw = SOURCE.archived(endpoint["compressedSha256"])
            if SOURCE.digest(raw) != endpoint["originalSha256"]:
                raise ValueError("Changed original SEC capital disclosure")
            cleaned = re.sub(r"\s+", " ", " ".join(SOURCE.NOTES.visible_blocks(raw)))
            capital = supplements(ticker, period, cleaned)
            if base["ratioPct"] is not None and base["ratioPct"] != capital["ratioPct"]:
                raise ValueError("Recovered ratio conflicts with the prior source read")
            if ticker == "SNV":
                bridge = synovus_bridge(cleaned)
        balance = loans["loansBeforeAllowanceUsdThousands"]
        measured = sensitivity(capital, balance)
        if bridge:
            bridge["cet1EstimateSensitivity"] = STRESS.sensitivities(bridge, PARENT.CET1, balance)
        for group in (counts, formations[decision]):
            group["predecessorFormationsReviewed"] += 1
            group["withOriginalParentRatio"] += capital["ratioPct"] is not None
            group["newOriginalParentRatios"] += base["ratioPct"] is None and capital["ratioPct"] is not None
            group["withOriginalParentSensitivity"] += measured is not None
            group["newOriginalParentSensitivities"] += measured is not None and base["capitalUsdThousands"] is None
            group["withContemporaneousBaselThreeEstimate"] += bridge is not None
        rows.append({"cohort": cohort, "decisionAt": decision, "cik": cik, "rssd": rssd, "ticker": ticker,
                     "period": period, "originalFiling": filing, "originalFilingSha256": endpoint["originalSha256"],
                     "loansBeforeAllowanceUsdThousands": balance, "predecessorTierOne": capital,
                     "predecessorTierOneSensitivity": measured, "filedBaselThreeEstimateWithoutAoci": bridge,
                     "retrospectiveFrY9cDifference": PARENT.compare(archive, capital) if archive else None})
    if len(rows) != 40 or len({(row["decisionAt"], row["cik"]) for row in rows}) != len(rows):
        raise ValueError("The replay does not cover the 40 frozen predecessor endpoints")
    return {"schemaVersion": 1, "mode": "dated-predecessor-consolidated-tier-one-sensitivity",
            "regulatoryTransition": RULE, "dependencySha256": dependencies, "counts": dict(counts),
            "formations": [{"decisionAt": decision, **formations[decision]} for decision in sorted(formations)],
            "policy": "Reduce the reported predecessor Tier 1 capital dollar for dollar by 100 or 300 basis points "
                      "of the original consolidated pre-allowance portfolio. Hold risk-weighted assets fixed. Give no "
                      "offsets for reserves, taxes, income or indemnity. Carry filed precision where amounts are inferred. "
                      "Store filed prospective Basel III estimates as a separate series. Keep retrospective reports for differences only.",
            "detail": SOURCE.store(rows)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    with parser.parse_args().output.open("x") as handle:
        handle.write(json.dumps(replay(), indent=2) + "\n")
