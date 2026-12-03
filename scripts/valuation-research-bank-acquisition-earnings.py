"""Replay filed acquisition earnings disclosures on their stated periods and bases."""

import argparse
import importlib.util
import json
from pathlib import Path
import re


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("bank_equity", HERE.with_name("valuation-research-bank-equity-rollforward.py"))
EQUITY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(EQUITY)
SOURCE = EQUITY.SOURCE
ACQUISITIONS = "bank-acquisition-receipt"
RELEASE = "https://www.sec.gov/Archives/edgar/data/715072/000071507226000004/exhibit991_rnstx4q2025earn.htm"
RELEASE_FILE = "0000715072-26-000004.exhibit991_rnstx4q2025earn.htm.gz"


def require(text, pattern):
    match = re.search(pattern, text, re.I)
    if not match:
        raise ValueError(f"Filed disclosure changed: {pattern}")
    return match


def table_values(blocks, label, count):
    index = blocks.index(label)
    cells = []
    for block in blocks[index + 1:]:
        if not re.fullmatch(r"[$—–()\d, −-]+", block):
            break
        if value := block.replace("$", "").strip():
            cells.append(value)
    values = EQUITY.monetary_columns(cells)
    if len(values) != count:
        raise ValueError(f"Expected {count} amounts for {label}: {values}")
    return values


def rnst_pro_forma(blocks, month, durations):
    heading = next(i for i, block in enumerate(blocks)
                   if block.startswith("Supplemental Pro Forma Combined Condensed Consolidated Results of Operations"))
    section = blocks[heading:heading + 72]
    narrative = " ".join(section[:32])
    require(narrative, rf"ended {month}, 2025 and 2024")
    require(narrative, r"as of January 1, 2024")
    require(narrative, r"excludes \$20,479 of merger-related expenses and \$66,612 of Day 1 acquisition provision expense")
    require(narrative, r"quarter of 2025 and instead includes such expenses in the first quarter of 2024")
    require(" ".join(section), r"impracticable")
    index = section.index("Net income - pro forma")
    years = [block for block in section[:index] if block in ("2024", "2025")]
    if years != ["2025", "2024"] * len(durations):
        raise ValueError(f"Unexpected Renasant pro forma period columns: {years}")
    measures = table_values(section, "Net income - pro forma", len(years))
    return [{"months": duration, "2025NetIncomeUsdThousands": current, "2024NetIncomeUsdThousands": prior}
            for duration, current, prior in zip(durations, measures[::2], measures[1::2])]


def rnst_annual(blocks, release, expected_common, expected_tangible):
    heading = blocks.index("Tangible Net Income, Adjusted Net Income and")
    body = blocks[heading:heading + 105]
    filed_net = table_values(body, "Net income (GAAP) (A)", 3)[0]
    filed_tangible = table_values(body, "Tangible net income (non-GAAP) (B)", 3)[0]
    if (filed_net * 1_000, filed_tangible * 1_000) != (expected_common, expected_tangible):
        raise ValueError("Renasant income and amortization anchors differ from the frozen basis")
    first = release.index("Net income and earnings per share:")
    table = release[first:first + 90]
    if [cell for cell in release[first - 13:first] if "Dec 31, " in cell or "Sep 30, " in cell] != [
        "Dec 31, 2025", "Sep 30, 2025", "Dec 31, 2024", "Dec 31, 2025", "Dec 31, 2024",
    ] or table_values(table, "Net income", 5)[3] != filed_net:
        raise ValueError("Renasant earnings release column or GAAP income differs")
    merger = -table_values(table, "Merger and conversion related expenses (net of tax)", 5)[3]
    cecl = -table_values(table, "Day 1 acquisition provision (net of tax)", 5)[3]
    adjusted = table_values(body, "Adjusted net income (non-GAAP) (C)", 3)[0]
    adjusted_tangible = table_values(body, "Adjusted tangible net income (non-GAAP) (D)", 3)[0]
    mortgage_gain = filed_net + merger + cecl - adjusted
    recorded_gain = -table_values(body, "Gain on sales of MSR", 3)[0]
    pretax_merger = table_values(body, "Merger and conversion related expense", 3)[0]
    pretax_cecl = sum(table_values(body, label, 3)[0] for label in (
        "Day 1 acquisition provision for loan losses", "Day 1 acquisition provision for unfunded commitments",
    ))
    other_adjustments = [table_values(body, label, 3)[0] for label in (
        "Gain on extinguishment of debt", "Gain on sale of insurance agency", "Losses on sales of securities (including impairments)",
    )]
    merger_line = body.index("Merger and conversion related expense")
    combined_tax = table_values(body[merger_line:], "Tax effect of adjustments noted above(1)", 3)[0]
    if (not 0 < merger <= pretax_merger or not 0 < cecl <= pretax_cecl or any(other_adjustments) or
            filed_net + pretax_merger + pretax_cecl - recorded_gain + combined_tax != adjusted or
            not 0 < mortgage_gain <= recorded_gain or adjusted_tangible - adjusted != filed_tangible - filed_net):
        raise ValueError("Issuer adjustment rows do not close to the filed reconciliations")
    return {"filedCommonEarningsUsdThousands": filed_net, "filedTangibleCommonEarningsUsdThousands": filed_tangible,
            "afterTaxMergerAndConversionExpenseUsdThousands": merger, "afterTaxDayOneAcquisitionProvisionUsdThousands": cecl,
            "pretaxMergerAndConversionExpenseUsdThousands": pretax_merger, "pretaxDayOneAcquisitionProvisionUsdThousands": pretax_cecl,
            "commonEarningsAfterTheseTwoAddbacksUsdThousands": filed_net + merger + cecl,
            "tangibleCommonEarningsAfterTheseTwoAddbacksUsdThousands": filed_tangible + merger + cecl,
            "impliedAfterTaxMortgageServicingRightsGainUsdThousands": mortgage_gain,
            "issuerAdjustedNetIncomeUsdThousands": adjusted, "issuerAdjustedTangibleNetIncomeUsdThousands": adjusted_tangible}


def run(args):
    scope, scope_digest = SOURCE.receipt(ACQUISITIONS)
    amort, amort_digest = SOURCE.receipt(EQUITY.AMORTIZATION)
    deps = {ACQUISITIONS: scope_digest, EQUITY.AMORTIZATION: amort_digest}
    if scope["dependencySha256"][EQUITY.AMORTIZATION] != amort_digest:
        raise ValueError("Acquisition and amortization histories differ")
    replay = json.loads(args.source_receipt.read_text()) if args.source_receipt else None
    if replay and replay["dependencySha256"] != deps:
        raise ValueError("Acquisition earnings replay uses different dependencies")
    available = json.loads(SOURCE.archived(scope["sources"]))
    read = {}

    def original(suffix):
        [url] = [url for url in available if url.endswith("/" + suffix)]
        pin = available[url]
        body = SOURCE.archived(pin["compressedSha256"])
        if url != pin["source"] or SOURCE.digest(body) != pin["originalSha256"]:
            raise ValueError(f"Original source differs: {url}")
        read[url] = pin
        return url, SOURCE.NOTES.visible_blocks(body)

    if replay:
        pin = replay["release"]
        body = SOURCE.archived(pin["compressedSha256"])
        if pin["source"] != RELEASE or pin["originalSha256"] != SOURCE.digest(body):
            raise ValueError("Earnings release checksum or source differs")
    else:
        body, checksum = SOURCE.stage_html(args.directory / RELEASE_FILE)
        pin = {"source": RELEASE, "originalSha256": SOURCE.digest(body), "compressedSha256": checksum}
    release = SOURCE.NOTES.visible_blocks(body)
    rnst = []
    for filename, period, month, durations in (
        ("rnst-20250630.htm", "2025-06-30", "June 30", (3, 6)),
        ("rnst-20250930.htm", "2025-09-30", "September 30", (3, 9)),
        ("rnst-20251231.htm", "2025-12-31", "December 31", (12,)),
    ):
        url, blocks = original(filename)
        rnst.append({"source": url, "periodEnd": period, "assumedAcquisitionDate": "2024-01-01",
                     "proFormaCombinedNetIncome": rnst_pro_forma(blocks, month, durations)})
    rows = json.loads(SOURCE.archived(amort["detail"]))
    [rnst_amort] = [row["target"] for cohort in rows if cohort["targetPeriod"] == "2025-12-31"
                    for row in cohort["cases"] if row["ticker"] == "RNST"]
    rnst[-1]["filedAdjustments"] = rnst_annual(blocks, release, rnst_amort["trailingCommonEarnings"],
                                             rnst_amort["commonIncomeAfterAmortizationAddback"])

    hwc_source, hwc = original("hwc-20251231.htm")
    text = " ".join(hwc)
    earned, prior = tuple(int(value.replace(",", "")) for value in
                          require(text, r"Trust fees ([\d,]+) ([\d,]+) 67,565").groups())
    whole, decimal = require(text, r"\$(\d+)\.(\d) million in personal trust fees as a result of the Sabal acquisition").groups()
    acquired = int(whole) * 1_000 + int(decimal) * 100
    cost = int(require(text, r"Sabal Trust Company acquisition expense ([\d,]+) — —")[1].replace(",", ""))
    snv_source, snv = original("snv-03312019x10q.htm")
    acquisition_note = next(i for i, block in enumerate(snv) if "does not provide separate summary financial information of FCB" in block)
    snv_section = snv[acquisition_note:acquisition_note + 70]
    snv_text = " ".join(snv_section)
    require(snv_text, r"Actual from Acquisition Date \(January 1, 2019\) through March 31, 2019.{0,12} "
                      r"Pro Forma for Three Months Ended March 31, 2018")
    actual, prior_pro_forma = table_values(snv_section, "Net income available to common shareholders", 2)
    global_one = require(snv_text, r"On October 1, 2016, Synovus completed its acquisition of all of the outstanding stock of Global One")
    return {
        "schemaVersion": 1, "mode": "filed-bank-acquisition-earnings", "dependencySha256": deps,
        "policy": "Preserve short-period pro forma or adjusted income on its filed basis. Measure disclosed fee and "
                  "transaction expense components. Comparable five-year standalone common earnings remain unresolved.",
        "release": pin, "sources": read, "renasant": rnst,
        "hancockWhitney": {"source": hwc_source, "periodEnd": "2025-12-31", "trustFeesUsdThousands": earned,
                           "priorYearTrustFeesUsdThousands": prior, "sabalTrustFeesApproxUsdThousands": acquired,
                           "legacyTrustFeesApproxUsdThousands": earned - acquired,
                           "acquisitionExpensePretaxUsdThousands": cost},
        "synovus": {"source": snv_source, "periodEnd": "2019-03-31",
                    "actualCommonEarningsUsdThousands": actual, "priorYearProFormaCommonEarningsUsdThousands": prior_pro_forma,
                    "pretaxMergerExpenseUsdThousands": table_values(snv_section, "Total merger-related expense", 1)[0],
                    "additionalScopeEvent": {"date": "2016-10-01", "counterparty": "Global One",
                                             "sourceTextSha256": SOURCE.digest(global_one[0].encode())}},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/scope"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    args.output.write_text(json.dumps(run(args), indent=2) + "\n")
