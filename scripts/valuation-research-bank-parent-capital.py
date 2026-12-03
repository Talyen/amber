"""Reconcile holding-company risk-based capital against original filed disclosures."""

import argparse
from collections import Counter, defaultdict
from datetime import date, datetime
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP
import importlib.util
import json
from pathlib import Path
import re


def load(name):
    path = Path(__file__).with_name(f"valuation-research-bank-{name}.py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CREDIT = load("credit-capital")
REGULATORY = load("regulatory")
SOURCE = CREDIT.SOURCE
RECOVERED_CREDIT = "bank-recovered-credit-capital-receipt"
CHICAGO_2019 = {
    "2019-03-31": "aacaa7a0aec4d939720ab264cb4aeb7226e25a5cec7a8f34edc58b07e4dabac0",
    "2019-06-30": "d8b1e4110a1045035497ab709e021eccab4395d45cc9704a05c39d26b63213f0",
    "2019-09-30": "d1a202574af9fb1948137db68ca2f72932c6322c5dc06cad5ae087fe709be569",
    "2019-12-31": "f0d2ed73509aed2edf405880f16015ef7a7741d897b9249f160a8495fc3fb629",
}
MDRM_CAPITAL = ("https://www.federalreserve.gov/apps/mdrm/data-dictionary/search/item"
                "?date_end=20190808&date_start=20190808&keyword=P859&rep_period=Before"
                "&rep_state=Opened&rep_status=All&show_conf=False&show_short_title=False")
USD = r"\$? ?([\d,]+)"
PCT = r"(\d+\.\d+) ?%?"
PAIR = USD + " " + PCT
CFR = r"(?:Common Equity Tier 1|Tier 1 Capital) to Risk-Weighted Assets Cullen/Frost"
FHB = r"Common Equity Tier 1 Capital and Tier 1 Capital"
HWC = r"(?:Tier 1 common equity capital|Common equity tier 1) \(to risk weighted assets\) Hancock Whitney Corporation"
SRCE = r"Common Equity Tier 1 Capital \(to Risk-Weighted Assets\): 1st Source Corporation"
RNST = r"Common equity tier 1 capital ratio"
HAFC = r"Common equity Tier 1 capital \(to risk-weighted assets\) Hanmi Financial"
CHCO = r"CET 1 Capital City Holding Company"
CET1 = "common-equity-tier-one"
LEGACY = "pre-basel-iii-tier-one"


def disclosed_date(period):
    day = date.fromisoformat(period)
    return f"{day:%B} {day.day}, {day.year}"


def matches(text, pattern):
    found = re.search(pattern, text, re.I)
    if not found:
        raise ValueError(f"Registered filing row missing: {pattern}")
    return found


def dollars(value):
    return int(value.replace(",", ""))


def decimal_ratio(numerator, denominator):
    return Decimal(numerator) * 100 / Decimal(denominator)


def precision(value):
    return Decimal(1).scaleb(value.as_tuple().exponent)


def rounding_agrees(computed, printed):
    return computed.quantize(precision(printed), rounding=ROUND_HALF_UP) == printed


def ratio_bounds(amount, ratio):
    """Conservative denominator interval from a $1,000-rounded numerator and a rounded percent."""
    amount_half_unit = Decimal("0.5")
    rate_half_unit = precision(ratio) / 2
    if amount <= amount_half_unit or ratio <= rate_half_unit:
        raise ValueError("Ineligible printed capital amount or ratio")
    return ((amount - amount_half_unit) * 100 / (ratio + rate_half_unit),
            (amount + amount_half_unit) * 100 / (ratio - rate_half_unit))


def requirement_pairs(row):
    return [(dollars(row[i]), Decimal(row[i + 1])) for i in range(3, len(row.groups()) + 1, 2)]


def filing_capital(ticker, period, text):
    """Read the registered parent row or table with the current report first."""
    caption = re.escape(disclosed_date(period))
    legacy = period.startswith("2014")
    exact = None
    amount = None
    minimums = []
    corroborating = []
    disputed_minimums = []
    ratio_precision = "nearest-published-decimal"
    if ticker == "GBCI" and legacy:
        found = matches(text, r"Tier 1 Capital Total Capital Tier 1 Leverage Capital "
                        r"Total stockholders[’'] equity.{0,850}? Total regulatory capital " + USD
                        + r" [\d,]+ [\d,]+ Risk-weighted assets " + USD
                        + r".{0,100}? Capital ratio " + PCT)
        amount, exact, ratio = dollars(found[1]), dollars(found[2]), Decimal(found[3])
    elif ticker == "GBCI" and period.endswith("-12-31"):
        start = matches(text, r"The following tables illustrate the FRB[’']s adequacy guidelines.{0,150}?"
                        + caption + r" Actual Required for Capital Adequacy Purposes ")
        region, separator, _ = text[start.end():start.end() + 1_000].partition("Tier 1 capital (to average assets)")
        if not separator:
            raise ValueError("The current Glacier Bancorp table must separate risk-based and leverage ratios")
        sections = [r"Total capital", r"Tier 1 capital", r"Common Equity Tier 1"]
        rows = [matches(region, section + r" \(to risk-weighted assets\) Consolidated " + PAIR + " " + PAIR)
                for section in sections]
        *corroborating, found = rows
        amount, ratio = dollars(found[1]), Decimal(found[2])
        minimums = [pair for row in rows for pair in requirement_pairs(row)]
    elif ticker == "BOH":
        label = "Tier 1 Capital" if legacy else "Common Equity Tier 1 Capital"
        found = matches(text, label + " " + USD + r"(?= [\d,$ ]* (?:Tier 1 Capital|Allowable Reserve))"
                        r".{0,240}? (?<!to )Risk-Weighted Assets(?: \d)? " + USD
                        + r".{0,120}? Key Regulatory Capital Ratios(?: \d)? " + label + " Ratio " + PCT)
        amount, exact, ratio = dollars(found[1]), dollars(found[2]), Decimal(found[3])
    elif ticker == "FHB":
        found = matches(text, FHB + " " + USD + r".{0,250}? Risk-Weighted Assets " + USD
                        + r".{0,110}? (?:FHI's )?Key Regulatory Capital Ratios Common Equity Tier 1 Capital Ratio " + PCT)
        amount, exact, ratio = dollars(found[1]), dollars(found[2]), Decimal(found[3])
    elif ticker == "ASB":
        found = matches(text, r"Risk-based Capital\([a-z]\) CET1(?:\([a-z]\))? " + USD + r".{0,200}? Total risk-weighted assets " + USD
                        + r".{0,140}? CET1 capital ratio(?:\([a-z]\))? " + PCT)
        amount, exact, ratio = dollars(found[1]), dollars(found[2]), Decimal(found[3])
    elif ticker == "HWC" and period.endswith("12-31"):
        found = matches(text, r"Risk-Based Capital and Capital Ratios \((?:\$ )?in thousands\) (?:\d{4} ){2,5}"
                        r"Common equity tier 1 capital " + USD + r".{0,370}? Risk-weighted assets " + USD
                        + r".{0,210}? Common equity tier 1 capital to risk-weighted assets (?:\* )?" + PCT)
        amount, exact, ratio = dollars(found[1]), dollars(found[2]), Decimal(found[3])
    elif ticker == "HWC":
        found = matches(text, HWC + r" 6\.50 % " + PCT)
        ratio = Decimal(found[1])
    elif ticker == "STBA" and period.endswith("-12-31"):
        found = matches(text, caption + r".{0,450}? Common Equity Tier 1 (?:\(to Risk-Weighted Assets\)|ratio) S&T "
                        + PAIR + " " + PAIR + " " + PAIR)
        amount, ratio = dollars(found[1]), Decimal(found[2])
        minimums = requirement_pairs(found)
    else:
        labels = {
            "BKU": (r"Tier 1 risk-based capital" if legacy else r"CET1 risk-based capital", 2 if legacy else 3),
            "FFBC": (r"(?:Tier 1|Common equity Tier 1) capital to risk-weighted assets Consolidated", 1),
            "WABC": (r"Tier 1 Capital \(to risk-weighted assets\) Consolidated Company" if legacy else
                     r"Common Equity Tier 1 Capital Company", 2 if legacy else 1),
            "CFR": (CFR, 2),
            "CHCO": (caption + r".{0,240}? " + CHCO, 2),
            "HAFC": (HAFC, 1),
            "SRCE": (SRCE, 3),
            "RNST": (caption + r" Renasant Corporation: (?:Risk-based capital ratios: |Tier 1 leverage ratio .{0,90}? )"
                     + RNST, 2),
            "STBA": (caption + r".{0,220}? S&T Bancorp, Inc\..{0,190}? Common equity tier 1 to risk-weighted assets "
                     r"4\.50 % 6\.50 %", 0),
            "BOKF": (caption + r".{0,240}? Common Equity Tier 1 Capital \(to Risk Weighted Assets\): Consolidated "
                     r"4\.50% 2\.50% 7\.00% N/A", 0),
            "PNFP": (caption + r".{0,1200}? "
                     + (r"Tier I capital to risk weighted assets:" if legacy else
                        r"Common equity Tier 1 capital(?: to risk weighted assets)?:?") + " Pinnacle Financial",
                     2 if legacy else 1),
            "ABCB": (caption + r".{0,1350}? CET1 Ratio \(common equity tier 1 capital to risk weighted assets\):"
                     r" (?:Consolidated|Company)", 1),
            "FBK": (caption + r".{0,1400}? Common Equity Tier 1 (?:\(CET1\)|Capital \(to risk-weighted assets\))"
                    r" FB Financial Corporation", 1),
            "WASH": (caption + r".{0,1200}? Common Equity Tier 1 Capital \(to Risk-Weighted Assets\): Corporation", 1),
        }
        label, requirement_count = labels[ticker]
        found = matches(text, label + " " + PAIR + (" " + PAIR) * requirement_count)
        amount, ratio = dollars(found[1]), Decimal(found[2])
        minimums = requirement_pairs(found)
        if period.startswith("2025"):
            extra_rows = {
                "BKU": (r"Tier 1 risk-based capital", r"Total risk-based capital"),
                "CHCO": (r"Tier 1 Capital City Holding Company", r"Total Capital City Holding Company"),
                "HAFC": (r"Tier 1 capital \(to risk-weighted assets\): Hanmi Financial",
                         r"Total capital \(to risk-weighted assets\): Hanmi Financial"),
                "RNST": (r"Tier 1 risk-based capital ratio", r"Total risk-based capital ratio"),
                "SRCE": (r"Tier 1 Capital \(to Risk-Weighted Assets\): 1st Source Corporation",
                         r"Total Capital \(to Risk-Weighted Assets\): 1st Source Corporation"),
            }
            # Hanmi and 1st Source place their other current parent rows before CET1.
            region = text if ticker in ("HAFC", "SRCE") else text[found.end():found.end() + 700]
            corroborating = [matches(region, extra + " " + PAIR + (" " + PAIR) * requirement_count)
                             for extra in extra_rows.get(ticker, ())]
            for evidence in corroborating:
                minimums.extend(requirement_pairs(evidence))
            if (ticker, period) == ("RNST", "2025-12-31"):
                leverage_minimum = matches(found[0], r"Tier 1 leverage ratio " + PAIR + " " + PAIR)
                total_minimum = requirement_pairs(corroborating[-1])[0]
                if (total_minimum != (dollars(leverage_minimum[3]), Decimal("10.00"))
                        or Decimal(leverage_minimum[4]) != Decimal("5.00")):
                    raise ValueError("Renasant's filed total capital minimum differs from the reviewed discrepancy")
                minimums.remove(total_minimum)
                disputed_minimums.append({"amountUsdThousands": total_minimum[0], "ratioPct": str(total_minimum[1]),
                                          "reason": "Total capital minimum repeats the leverage minimum amount"})

    if exact and not rounding_agrees(decimal_ratio(amount, exact), ratio):
        raise ValueError(f"Inconsistent directly filed capital ratio for {ticker} {period}")
    bounds = None
    if amount:
        bounds = ratio_bounds(amount, ratio)
        if minimums and ticker == "PNFP" and legacy:
            try:
                CREDIT.implied_rwa(minimums)
            except ValueError:
                disputed_minimums = [{"amountUsdThousands": value, "ratioPct": str(pct),
                                      "reason": "The two printed thresholds imply different risk-weighted assets"}
                                     for value, pct in minimums]
                minimums = []
        if minimums:
            minimum_bounds = CREDIT.implied_rwa(minimums)
            bounds = max(bounds[0], minimum_bounds[0]), min(bounds[1], minimum_bounds[1])
            if ticker == "GBCI":
                for row in corroborating:
                    low, high = ratio_bounds(dollars(row[1]), Decimal(row[2]))
                    bounds = max(bounds[0], low), min(bounds[1], high)
            if bounds[0] >= bounds[1]:
                disclosed_pairs = [(amount, ratio), *((dollars(row[1]), Decimal(row[2])) for row in corroborating)]
                if ((ticker, period) != ("HAFC", "2025-03-31") or len(disclosed_pairs) != 3 or
                        any(decimal_ratio(value, end).quantize(precision(pct), rounding=ROUND_FLOOR) != pct
                            for value, pct in disclosed_pairs for end in minimum_bounds)):
                    raise ValueError(f"Filed capital amounts have incompatible denominator bounds for {ticker} {period}")
                ratio_precision = "all-three-risk-based-ratios-consistent-with-truncation"
                bounds = minimum_bounds
    return {"capitalUsdThousands": amount, "ratioPct": str(ratio), "riskWeightedAssetsUsdThousands": exact,
            "riskWeightedAssetsIntervalUsdThousands": (
                [str(bounds[0].quantize(Decimal("0.0001"), rounding=ROUND_FLOOR)),
                 str(bounds[1].quantize(Decimal("0.0001"), rounding=ROUND_CEILING))] if bounds and not exact else None),
            "requirements": [{"amountUsdThousands": value, "ratioPct": str(pct)} for value, pct in minimums],
            "disputedRequirements": disputed_minimums,
            "ratioPrecision": ratio_precision, "evidence": [found[0], *(row[0] for row in corroborating)]}


def historical_capital(row, rssd, period):
    if row["RSSD9001"] != rssd or row["RSSD9999"] != period.replace("-", "") or int(row["BHCK2170"] or 0) <= 0:
        raise ValueError(f"Report does not establish the consolidated parent for {rssd} {period}")
    legacy = period.startswith("2014")
    numerator, denominator, ratio = (("BHCK8274", "BHCKA223", "BHCK7206") if legacy else
                                     ("BHCAP859", "BHCAA223", "BHCAP793"))
    if not row[numerator] and period == "2020-03-31":
        numerator = "BHCWP859"
    amount, rwa, printed = int(row[numerator]), int(row[denominator]), Decimal(row[ratio])
    if min(amount, rwa, printed) <= 0:
        raise ValueError(f"Missing positive regulatory capital for {rssd} {period}")
    computed = decimal_ratio(amount, rwa)
    if not rounding_agrees(computed, printed):
        raise ValueError(f"Regulatory ratio fails reconciliation for {rssd} {period}")
    status = "numerically-reconciled-across-archive-columns" if numerator == "BHCWP859" else "reconciled"
    return {"filedLegalName": row["RSSD9017"], "capitalUsdThousands": amount, "riskWeightedAssetsUsdThousands": rwa,
            "ratioPct": str(printed), "reconstructedRatioPct": str(computed.quantize(Decimal("0.0001"))),
            "fields": {"capital": numerator, "riskWeightedAssets": denominator, "ratio": ratio}, "status": status}


def compare(archive, filing):
    differences = {}
    for field in ("capitalUsdThousands", "riskWeightedAssetsUsdThousands"):
        if filing[field] is not None and filing[field] != archive[field]:
            differences[field] = filing[field] - archive[field]
    if not rounding_agrees(decimal_ratio(archive["capitalUsdThousands"], archive["riskWeightedAssetsUsdThousands"]),
                           Decimal(filing["ratioPct"])):
        differences["ratioPct"] = str(Decimal(filing["ratioPct"]) - Decimal(archive["ratioPct"]))
    if interval := filing["riskWeightedAssetsIntervalUsdThousands"]:
        low, high = map(Decimal, interval)
        if not low <= archive["riskWeightedAssetsUsdThousands"] <= high:
            differences["archiveRiskWeightedAssetsOutsideFiledInterval"] = True
    return differences


def before_decision(filing, decision):
    cutoff = datetime.fromisoformat(decision.replace("Z", "+00:00"))
    return (datetime.fromisoformat(filing["acceptedAt"].replace("Z", "+00:00")) < cutoff and
            date.fromisoformat(filing["filed"]) < cutoff.date())


def replay(directory, recovered=False):
    deps = {}

    def receipt(name):
        value, deps[name] = SOURCE.receipt(name)
        return value

    credit = receipt(RECOVERED_CREDIT if recovered else "bank-credit-capital-receipt")
    tangible = receipt("bank-tangible-receipt")
    amortization = receipt("bank-amortization-receipt")
    regulator = receipt("bank-regulatory-receipt")
    for name in ("bank-tangible-receipt", "bank-amortization-receipt"):
        if credit["dependencySha256"][name] != deps[name]:
            raise ValueError(f"Capital source is no longer the frozen {name}")
    inputs = json.loads(SOURCE.archived(credit["detail"]))
    docs = {}
    doc_sets = [amortization["documents"], tangible["documents"]]
    if recovered:
        equity = receipt(CREDIT.RECOVERED_EQUITY)
        if credit["dependencySha256"][CREDIT.RECOVERED_EQUITY] != deps[CREDIT.RECOVERED_EQUITY]:
            raise ValueError("Recovered parent-capital inputs differ from the credit archive")
        doc_sets.append(equity["sources"])
    for doc_set in doc_sets:
        docs.update(json.loads(SOURCE.archived(doc_set)))
    grouped = defaultdict(dict)
    for row in inputs:
        for sleeve in ("formation", "target"):
            filing = row["consolidatedCreditProvision"][sleeve]["periodComponents"]["current"]["filing"]
            key = row["cik"], row["holdingCompanyRssd"]
            if key in grouped[filing["periodEnd"]]:
                raise ValueError(f"Duplicate holding-company endpoint: {key} {filing['periodEnd']}")
            grouped[filing["periodEnd"]][key] = row, sleeve, filing

    sources, output, counts = {}, [], Counter()
    for period, endpoints in sorted(grouped.items()):
        reports = {}
        if period in regulator["sources"] or period in CHICAGO_2019:
            _, reports, pin = REGULATORY.read_reports(directory, period)
            expected = CHICAGO_2019.get(period) or regulator["sources"][period]["archive"]["sha256"]
            if pin["archive"]["sha256"] != expected:
                raise ValueError(f"Regulatory file differs from the frozen archive: {period}")
            sources[period] = pin
        for (cik, rssd), (row, sleeve, filing) in sorted(endpoints.items()):
            if not filing["source"].startswith(f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/"):
                raise ValueError(f"Filing issuer differs from frozen cohort: {filing['accession']}")
            document = docs[filing["accession"]]
            raw = SOURCE.archived(document["compressedSha256"])
            if SOURCE.digest(raw) != document["originalSha256"] or document["source"] != filing["source"]:
                raise ValueError(f"Original SEC disclosure has changed: {filing['accession']}")
            text = re.sub(r"\s+", " ", " ".join(SOURCE.NOTES.visible_blocks(raw)).replace("\u200b", ""))
            if recovered and row["ticker"] == "GBCI" and not period.startswith("2014"):
                original = {"status": "parent-ratio-unverified-in-securities-filing",
                            "capitalUsdThousands": None, "ratioPct": None, "riskWeightedAssetsUsdThousands": None,
                            "riskWeightedAssetsIntervalUsdThousands": None, "disputedRequirements": [],
                            "ratioPrecision": None, "filedCharterRatioDisclosure": bool(
                                re.search(r"Glacier Bank (?:actual regulatory ratios )?\d+\.\d+ ?%", text))}
            else:
                original = filing_capital(row["ticker"], period, text)
            public_at_formation = sleeve == "formation" and before_decision(filing, row["decisionAt"])
            original.update(filing=filing, originalSha256=document["originalSha256"],
                            compressedSha256=document["compressedSha256"], publicBeforeFormation=public_at_formation)
            regulatory = historical_capital(reports[rssd], rssd, period) if reports else None
            discrepancies = compare(regulatory, original) if regulatory and original["ratioPct"] is not None else None
            counts["endpointDisclosures"] += original["ratioPct"] is not None
            counts["publicFormationDisclosures"] += public_at_formation and original["ratioPct"] is not None
            if recovered:
                counts["endpointsReviewed"] += 1
                counts["parentRatiosAvailableFromFilingOrArchive"] += regulatory is not None or original["ratioPct"] is not None
            counts["originalFiledAmounts"] += original["capitalUsdThousands"] is not None
            counts["originalExactRiskWeightedAssets"] += original["riskWeightedAssetsUsdThousands"] is not None
            counts["originalBoundedRiskWeightedAssets"] += original["riskWeightedAssetsIntervalUsdThousands"] is not None
            counts["archiveEndpoints"] += regulatory is not None
            counts["archiveCrossColumnCandidates"] += bool(regulatory and regulatory["fields"]["capital"] == "BHCWP859")
            counts["archiveDisagreements"] += bool(discrepancies)
            counts["archiveRatioDisagreements"] += bool(discrepancies and "ratioPct" in discrepancies)
            counts["disputedOriginalRequirements"] += len(original["disputedRequirements"])
            counts["originalRatioTruncationCases"] += original["ratioPrecision"] is not None and original[
                "ratioPrecision"] != "nearest-published-decimal"
            counts["ratioOnlyWithoutHistoricalArchive"] += not regulatory and original["capitalUsdThousands"] is None and (
                original["ratioPct"] is not None)
            counts["legacyTierOneEndpoints"] += period.startswith("2014")
            output.append({"decisionAt": row["decisionAt"], "cik": cik, "ticker": row["ticker"], "rssd": rssd,
                           "sleeve": sleeve, "period": period, "regime": LEGACY if period.startswith("2014") else CET1,
                           "originalSec": original, "frY9cArchive": regulatory, "differencesFromFrY9cArchive": discrepancies})

    return {"schemaVersion": 1, "mode": "recovered-bank-consolidated-holding-company-risk-based-capital" if recovered else
            "bank-consolidated-holding-company-risk-based-capital",
            "dependencySha256": deps, "counts": dict(counts), "regulatorySources": sources,
            "regulatoryCapitalDefinition": MDRM_CAPITAL,
            "policy": "Use the original SEC capital disclosure on the consolidated holding-company basis. "
                      "The Chicago Fed archive gives retrospective cross-checks with separate reported series. "
                      "The four March 2020 alternate-column numerators are candidates for the standardized ratio. "
                      "A historical archive observation cannot establish public availability at formation. "
                      "Keep Tier 1 on the 2014 legacy basis and preserve all SEC and archive differences.",
            "comparisonsWithDifferences": [{k: row[k] for k in ("ticker", "period", "sleeve", "differencesFromFrY9cArchive")}
                                           for row in output if row["differencesFromFrY9cArchive"]],
            "detail": SOURCE.store(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/regulatory"))
    parser.add_argument("--output", type=Path)
    parser.add_argument("--recovered", action="store_true")
    args = parser.parse_args()
    if args.output is None:
        args.output = Path("research/valuation") / (
            "bank-recovered-parent-capital-receipt.json" if args.recovered else "bank-parent-capital-receipt.json")
    report = replay(args.directory, recovered=args.recovered)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["counts"], indent=2))
