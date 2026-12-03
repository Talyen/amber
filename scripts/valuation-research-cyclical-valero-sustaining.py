"""Reconcile dated Valero sustaining and growth disclosures to original investing cash."""

import argparse
from collections import Counter
from datetime import datetime
import json
from pathlib import Path
import re
import runpy


STATEMENTS = runpy.run_path(str(Path(__file__).with_name("valuation-research-cyclical-statements.py")))
CATALOG = "cyclical-filing-intake"
CIK = "0001035002"
QUARTERS_2019 = {
    "first": ("2019-03-31", "0001035002-19-000010"),
    "second": ("2019-06-30", "0001035002-19-000035"),
    "third": ("2019-09-30", "0001035002-19-000043"),
    "fourth": ("2019-12-31", "0001035002-20-000004"),
}
QUARTERS = {
    "first": ("2020-03-31", "0001035002-20-000014"),
    "second": ("2020-06-30", "0001035002-20-000038"),
    "third": ("2020-09-30", "0001035002-20-000048"),
    "fourth": ("2020-12-31", "0001035002-21-000012"),
}
ANNUAL_RECONCILIATION = "0001193125-21-178737"
EARLY_2013 = "0001193125-14-045897"
EARLY_2014 = "0001193125-15-075055"
MARCH_2017 = "0001193125-17-096446"
MARCH_2020 = "0001193125-20-057746"
NOVEMBER_2020 = "0001193125-20-292280"
SLIDES = {
    EARLY_2013: "g676948image15.jpg",
    EARLY_2014: "g883907ex99_1s17gbgd.jpg",
    MARCH_2017: "g366097ex99_01s12g1.jpg",
    MARCH_2020: "g872659ex99_01s7g1.jpg",
    NOVEMBER_2020: "g93099page020.jpg",
}
YEAR_END_2015 = "0001035002-16-000066"
YEAR_END_2017 = "0001035002-18-000003"
ANNUAL_STATEMENT_RECEIPT = "cyclical-statement-review-receipt"
YEAR_END_2019 = "0001035002-20-000007"
NUMBER = r"([\d,]+)"
QUARTER_NOTE = (r"Capital investments totaled \$" + NUMBER + r" million in the {ordinal} quarter of {year}, "
                r"of which \$" + NUMBER + r" million was for sustaining the business, including costs for "
                r"turnarounds, catalysts and regulatory compliance\.")


def numbers(raw):
    return [int(token.replace("$", "").replace(",", "")) for token in raw.split()]


def read_document(pin):
    raw = STATEMENTS["read_archive"](pin["html"], decode=False)
    if STATEMENTS["DIGEST"](raw) != pin["htmlSha256"]:
        raise ValueError("An original Valero source differs from its pinned content")
    return raw


def quarterly_disclosure(raw, ordinal, year):
    text = " ".join(STATEMENTS["NOTES"]["BLOCKS"](raw))
    found = re.findall(QUARTER_NOTE.format(ordinal=ordinal, year=year), text, re.I)
    if len(found) != 1:
        raise ValueError(f"Expected one actual capital-investment disclosure in the {ordinal}-quarter press release")
    gross, sustaining = (int(amount.replace(",", "")) for amount in found[0])
    if not 0 < sustaining < gross:
        raise ValueError("Quarter totals do not reconcile to their sustaining component")
    return {"totalInvestmentMillions": gross, "sustainingMillions": sustaining}


def reconciliation_table(raw, period_headers, fields):
    results = {}
    tables = STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)
    for ordinal, table in enumerate(tables, 1):
        headers = {cell[2]: cell for row in table[:4] for cell in row if cell[2] in period_headers}
        if set(headers) != set(period_headers) or not any(
                row and STATEMENTS["row_label"](row) == "Total capital investments" for row in table):
            continue
        years = [(left, right, text) for row in table[:4] for left, right, text in row if text in ("2020", "2019")]
        periods = sorted(period_headers.items(), key=lambda item: headers[item[0]][0])
        if [year[2] for year in years] != ["2020", "2019"] * len(periods) or years[0][0] != headers[periods[0][0]][0]:
            raise ValueError("Each printed Valero capital period must show the current year followed by the prior year")
        # The September exhibit inserts spacer columns in the period heading row.
        for (_, period), year in zip(periods, years[::2]):
            if period in results:
                raise ValueError("Valero capital evidence has conflicting original tables")
            results[period] = {}
            for field, label in fields.items():
                [row] = [row for row in table if row and STATEMENTS["row_label"](row) == label]
                value = STATEMENTS["original_value"](row, year[0], year[1])
                if not value or value[0] != int(value[0]):
                    raise ValueError("Valero capital investment totals have changed")
                results[period][field] = {"valueMillions": int(value[0]), "table": ordinal, "column": value[1] + 1, "label": label}
    if set(results) != set(period_headers.values()):
        raise ValueError("Valero capital evidence lacks the registered reporting periods")
    return results


def later_reconciliation(raw):
    text = " ".join(STATEMENTS["NOTES"]["BLOCKS"](raw))
    lines = {
        "sustainingExcludingViesMillions": r"Sustaining capital expenditures \(excluding VIEs\)",
        "dgdSustainingMillions": "Sustaining capital expenditures of DGD",
        "consolidatedSustainingMillions": "Total sustaining capital expenditures",
        "attributableSustainingMillions": "Sustaining capital expenditures attributable to Valero",
    }
    caption = r"Year Ended December 31, " + " ".join(str(year) for year in range(2012, 2021))
    section = re.split(r"RECONCILIATION OF TOTAL GROWTH CAPITAL INVESTMENTS", text, maxsplit=1, flags=re.I)[0]
    if not re.search(caption, section, re.I):
        raise ValueError("The later Valero release lacks its registered annual columns")
    amounts = {}
    for field, label in lines.items():
        found = re.findall(label + r"\s+((?:\$?[\d,]+\s+){8}\$?[\d,]+)\b", section, re.I)
        if len(set(found)) != 1:
            raise ValueError(f"The later Valero release lacks a unique year-end row for {field}")
        amounts[field] = numbers(found[0])
    [partner] = re.findall(r"DGD['’]s sustaining capital expenditures attributable to our joint venture partner "
                           r"((?:\([\d,]+\)\s+){8}\([\d,]+\))", section, re.I)
    amounts["dgdPartnerAdjustmentMillions"] = [-value for value in numbers(partner.replace("(", "").replace(")", ""))]
    annuals = {}
    for index, year in enumerate(range(2012, 2021)):
        row = {field: values[index] for field, values in amounts.items()}
        if (row["sustainingExcludingViesMillions"] + row["dgdSustainingMillions"] != row["consolidatedSustainingMillions"]
                or row["consolidatedSustainingMillions"] + row["dgdPartnerAdjustmentMillions"] != row["attributableSustainingMillions"]):
            raise ValueError(f"The later Valero exhibit fails to reconcile {year} sustaining spending")
        annuals[str(year)] = row
    return annuals


def source_accessions():
    return ({access for _, access in QUARTERS.values()} | {access for _, access in QUARTERS_2019.values()}
            | SLIDES.keys() | {YEAR_END_2015, YEAR_END_2017, ANNUAL_RECONCILIATION})


def chart_text(raw, basename):
    position = re.search(rb'<img\b[^>]*\bsrc=["\']' + re.escape(basename.encode()) + rb'["\'][^>]*>', raw, re.I)
    if not position:
        raise ValueError("The filed Valero exhibit must attach the identified capital chart")
    following = re.split(rb"<img\b", raw[position.end():], maxsplit=1, flags=re.I)[0]
    return " ".join(STATEMENTS["NOTES"]["BLOCKS"](following))


def chart_history(sources):
    chart = {}
    for access, basename in SLIDES.items():
        exhibit = read_document(sources[access]["exhibit"])
        pin = sources[access]["slide"]
        prefix = sources[access]["exhibit"]["source"].rsplit("/", 1)[0]
        image = STATEMENTS["read_archive"](pin["jpeg"], decode=False)
        if pin["source"] != f"{prefix}/{basename}" or STATEMENTS["DIGEST"](image) != pin["sha256"] or not image.startswith(b"\xff\xd8"):
            raise ValueError(f"Valero chart image does not reconcile to its registered exhibit: {access}")
        chart[access] = chart_text(exhibit, basename)

    patterns = {
        EARLY_2013: (r"Valero Capital Spending \(millions\).*?2013 Actual 2014 Estimate", (2755, 1255, 795, 635, 70)),
        EARLY_2014: (r"Disciplined Capital Investment.*?2014 2015E 2016E", (2815, 555, 655, 690, 915)),
    }
    for access, (pattern, required) in patterns.items():
        found = re.search(pattern, chart[access], re.I)
        if not found or not set(required) <= {int(x.replace(",", "")) for x in re.findall(r"\$([\d,]+)", found[0])}:
            raise ValueError(f"Valero capital chart must contain the labeled annual actual column: {access}")
    if not re.search(r"2013 spending included \$63 million for retail \(CST Brands\) through April", chart[EARLY_2013]):
        raise ValueError("Valero FY2013 actuals must preserve partial-year retail scope")

    labeled_2017 = {"2015": 1500, "2016": 1400}
    if not re.search(r"growth capex carried forward for Diamond Pipeline from 2016 to 2017", chart[MARCH_2017], re.I):
        raise ValueError("Valero's 2017 exhibit must contain the identified capital allocation chart")

    # Register the slide's colored sustaining labels in x-axis order. PDF-to-HTML text order
    # differs between the charts, so compare the labels and the attached images separately.
    amounts = (1600, 1500, 1200, 1400, 1400, 1300, 1900, 1700)
    by_year = dict(zip(map(str, range(2012, 2020)), amounts))
    dollar_labels = Counter(f"{amount / 1000:.1f}" for amount in amounts)
    rows = {}
    for access in (MARCH_2020, NOVEMBER_2020):
        text = chart[access]
        if (not re.search(r"2012 2013 2014 2015 2016 2017 2018 2019", text)
                or not re.search(r"sustaining capex includes costs for turnarounds and catalysts and regulatory compliance", text, re.I)
                or dollar_labels - Counter(re.findall(r"\$(\d\.\d)\b", text))):
            raise ValueError(f"Valero's chart must corroborate the registered eight actual sustaining labels: {access}")
        rows[access] = {"sustainingMillionsByYear": by_year, "displayStepMillions": 100,
                        "deductsPartnerShareOfDgd": bool(re.search(r"excludes 50% of DGD", text, re.I)),
                        "explicitlyExcludesOtherVies": "other variable interest entities" in text.lower()}
        if not rows[access]["deductsPartnerShareOfDgd"]:
            raise ValueError("The capital charts need the filed Diamond Green Diesel ownership convention")
    early = {
        "2013": {"accession": EARLY_2013, "sustainingComponentsMillions": {"reliability": 795, "turnarounds": 635, "regulatory": 70},
                 "growthComponentsMillions": {"strategicAndEconomicGrowth": 1255},
                 "totalMillions": 2755, "includesPartialYearRetailTotalCapitalMillions": 63},
        "2014": {"accession": EARLY_2014, "sustainingComponentsMillions": {"sustaining": 555, "turnaroundsAndCatalysts": 655},
                 "growthComponentsMillions": {"refiningRenewablesAndOther": 690, "logistics": 915}, "totalMillions": 2815},
    }
    for row in early.values():
        row["sustainingMillions"] = sum(row["sustainingComponentsMillions"].values())
        row["growthMillions"] = sum(row["growthComponentsMillions"].values())
        if row["sustainingMillions"] + row["growthMillions"] != row["totalMillions"]:
            raise ValueError("Valero original capital chart components must reconcile to the historical total")
    return {
        "chartEvidence": "Transcribed from the archived original images and corroborated with exhibit text where available.",
        "earlyAsPublished": early,
        "march2017Chart": {"accession": MARCH_2017, "sustainingMillionsByYear": labeled_2017, "displayStepMillions": 100},
        "roundedHistory": rows,
    }


def annual_release_checks(sources):
    patterns = {
        "2015": (YEAR_END_2015, r"In 2015, capital investment was \$2\.4 billion.{0,120}?consisting of \$1\.4 billion for stay-in-business capital"),
        "2017": (YEAR_END_2017, r"For 2017, capital investments totaled \$2\.4 billion, consisting of \$1\.3 billion for sustaining the business"),
    }
    for access, pattern in patterns.values():
        raw = read_document(sources[access]["exhibit"])
        if not re.search(pattern, " ".join(STATEMENTS["NOTES"]["BLOCKS"](raw)), re.I):
            raise ValueError(f"Valero original annual release lacks its historical sustaining label: {access}")
    return {"2015": {"accession": YEAR_END_2015, "sustainingMillions": 1400, "displayStepMillions": 100},
            "2017": {"accession": YEAR_END_2017, "sustainingMillions": 1300, "displayStepMillions": 100}}


def historical2019_cash_statement(targets, filings):
    receipt, digest = STATEMENTS["load_receipt"](ANNUAL_STATEMENT_RECEIPT)
    pin = STATEMENTS["read_archive"](receipt["documents"])[YEAR_END_2019]
    target = targets[YEAR_END_2019]
    raw = read_document(pin)
    rows = {
        "ordinary": r"Capital expenditures \(excluding variable interest entities \(VIEs\)\)",
        "dgd": r"Diamond Green Diesel Holdings LLC \(DGD\)",
        "otherVies": "Other VIEs",
        "turnaroundExcludingVies": r"Deferred turnaround and catalyst cost expenditures \(excluding VIEs\)",
        "dgdTurnaround": "Deferred turnaround and catalyst cost expenditures of DGD",
        "jointVentures": "Investments in unconsolidated joint ventures",
    }
    out = []
    tables = STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)
    for ordinal, table in enumerate(tables, 1):
        labels = STATEMENTS["matching_rows"](table, re.compile("Net cash provided by operating activities", re.I))
        if not labels or not STATEMENTS["matching_rows"](table, re.compile(rows["ordinary"], re.I)):
            continue
        [(at, operating)] = labels
        [column] = STATEMENTS["dated_columns"](table, at, target["periodEnd"])
        cash = STATEMENTS["original_value"](operating, *column[:2], aligned=True)
        anchor = STATEMENTS["exact_anchor"](cash[0], column[2], filings[YEAR_END_2019]["financials"]["operatingCashFlow"])
        if not anchor or anchor[0] != "USD" or anchor[3] != 1000000:
            continue
        components = {}
        for label, pattern in rows.items():
            [(index, row)] = STATEMENTS["matching_rows"](table, re.compile(pattern, re.I))
            value = STATEMENTS["original_value"](row, *column[:2], aligned=True)
            if value is None or value[0] > 0 or value[0] != int(value[0]):
                raise ValueError("Valero 2019 annual capital components must retain the filed USD million outflows")
            components[label] = STATEMENTS["amount_trace"](value, anchor, ordinal, index, row[0][2])
        out.append(components)
    if len(out) != 1:
        raise ValueError("Valero 2019 needs one original parent investing statement tied to the tagged operating cash flow")
    return digest, {"filing": target, "htmlSha256": pin["htmlSha256"], "components": out[0]}


def replay(documents):
    catalog, catalog_sha = STATEMENTS["load_receipt"](CATALOG)
    freeze_receipt, _ = STATEMENTS["load_receipt"](STATEMENTS["FREEZE"])
    formations, filings, targets, _, frozen = STATEMENTS["inputs"]()
    if any(catalog[key] != freeze_receipt[key] for key in ("registrationSha256", "identityReceiptSha256")):
        raise ValueError("Valero's filing catalog differs from the formation freeze")
    ref = STATEMENTS["read_archive"](catalog["detail"])[CIK]["sources"][f"CIK{CIK}.json"]
    original = STATEMENTS["read_archive"](ref)
    if str(original["cik"]).zfill(10) != CIK:
        raise ValueError("Issuer differs from the frozen Valero filing source")
    recent = original["filings"]["recent"]
    expected = source_accessions()
    if set(documents) != expected:
        raise ValueError("Valero must use one pinned filing per registered observation")
    sources = {}
    for access in sorted(expected):
        cover, exhibit = (documents[access][role] for role in ("cover", "exhibit"))
        raw = read_document(cover)
        i = recent["accessionNumber"].index(access)
        prefix = f"https://www.sec.gov/Archives/edgar/data/{int(CIK)}/{access.replace('-', '')}/"
        basename = exhibit["source"].removeprefix(prefix)
        if (recent["form"][i] != "8-K" or cover["source"] != prefix + recent["primaryDocument"][i]
                or not re.fullmatch(r"[a-zA-Z0-9_.-]+\.htm", basename)):
            raise ValueError(f"Invalid catalog entry or original exhibit path: {access}")
        attachment = re.search(rb'href\s*=\s*["\']' + re.escape(basename.encode()) + rb'["\']', raw, re.I)
        filing_index = documents[access].get("filingIndex")
        if not attachment:
            if not filing_index or filing_index["source"] != prefix + access + "-index.htm":
                raise ValueError(f"The filed cover or original index must list the exhibit: {access}")
            index = read_document(filing_index)
            document_link = exhibit["source"].removeprefix("https://www.sec.gov").encode()
            if not re.search(rb'href\s*=\s*["\']' + re.escape(document_link) + rb'["\']', index, re.I):
                raise ValueError(f"The original SEC filing index does not attach the Valero exhibit: {access}")
        sources[access] = {"filed": recent["filingDate"][i], "acceptedAt": recent["acceptanceDateTime"][i],
                           "cover": cover, "exhibit": exhibit}
        if access in SLIDES:
            sources[access]["slide"] = documents[access]["slide"]
        if filing_index:
            sources[access]["filingIndex"] = filing_index

    def read_quarters(registration):
        return [{"periodEnd": end, "accession": access,
                 **quarterly_disclosure(read_document(sources[access]["exhibit"]), ordinal, end[:4])}
                for ordinal, (end, access) in registration.items()]

    quarterly = read_quarters(QUARTERS)
    quarterly_2019 = read_quarters(QUARTERS_2019)
    history = chart_history(sources)
    release_checks = annual_release_checks(sources)
    statements_sha, actual_2019 = historical2019_cash_statement(targets, filings)
    q3_access = QUARTERS["third"][1]
    q4_access = QUARTERS["fourth"][1]
    fields = {"consolidated": "Total capital investments", "attributable": "Capital investments attributable to Valero"}
    september = reconciliation_table(read_document(sources[q3_access]["exhibit"]),
                                     {"Three Months Ended September 30,": "quarter", "Nine Months Ended September 30,": "fiscalToDate"},
                                     {**fields, "otherVies": "Other VIEs"})
    december = reconciliation_table(read_document(sources[q4_access]["exhibit"]),
                                    {"Three Months Ended December 31,": "quarter", "Year Ended December 31,": "annual"}, fields)
    later_history = later_reconciliation(read_document(sources[ANNUAL_RECONCILIATION]["exhibit"]))
    later = later_history["2020"]
    rounded_sustaining = history["roundedHistory"][MARCH_2020]["sustainingMillionsByYear"]
    revisions = {year: later_history[year]["attributableSustainingMillions"] - amount for year, amount in rounded_sustaining.items()}
    sources2019 = actual_2019["components"]
    consolidated2019 = -sum(row["value"] for row in sources2019.values()) // 1000000
    other_vies2019 = -sources2019["otherVies"]["value"] // 1000000
    sustained2019 = sum(row["sustainingMillions"] for row in quarterly_2019)
    reported_total2019 = sum(row["totalInvestmentMillions"] for row in quarterly_2019)
    if consolidated2019 - other_vies2019 != reported_total2019:
        raise ValueError("The four original 2019 quarterly capital totals must match annual cash excluding other VIEs")
    quarter_sustaining = sum(row["sustainingMillions"] for row in quarterly)
    quarter_total = sum(row["totalInvestmentMillions"] for row in quarterly)
    other_vies_first_half = september["fiscalToDate"]["otherVies"]["valueMillions"] - september["quarter"]["otherVies"]["valueMillions"]
    annual_total = december["annual"]["consolidated"]["valueMillions"]
    if (september["quarter"]["consolidated"]["valueMillions"] != quarterly[2]["totalInvestmentMillions"]
            or december["quarter"]["consolidated"]["valueMillions"] != quarterly[3]["totalInvestmentMillions"]
            or september["fiscalToDate"]["consolidated"]["valueMillions"] + quarterly[3]["totalInvestmentMillions"] != annual_total
            or quarter_total + other_vies_first_half != annual_total
            or december["annual"]["attributable"]["valueMillions"] >= annual_total):
        raise ValueError("Other VIE capital reported in September must reconcile the fiscal-year capital evidence")
    coverage = []
    for formation in formations:
        decision = formation["decisionAt"]
        cutoff = datetime.fromisoformat(decision.replace("Z", "+00:00"))

        def known(access):
            return datetime.fromisoformat(sources[access]["acceptedAt"].replace("Z", "+00:00")) < cutoff

        [issuer_history] = [row for row in formation["histories"] if row["issuer"]["cik"] == CIK]
        years = [row["filing"]["periodEnd"][:4] for row in issuer_history["annuals"]]
        available_charts = [access for access in (MARCH_2020, NOVEMBER_2020) if known(access)]
        covered_early = [year for year in years if year in history["earlyAsPublished"]
                         and known(history["earlyAsPublished"][year]["accession"])]
        covered_rounded = [year for year in years if year in rounded_sustaining and available_charts]
        coverage.append({
            "decisionAt": decision, "publishedQuarterEnds": [row["periodEnd"] for row in quarterly if known(row["accession"])],
            "annualTotalPublished": known(q4_access), "exactAnnualSustainingBridgePublished": known(ANNUAL_RECONCILIATION),
            "requiredFiscalYears": years, "asPublishedEarlyActualYears": covered_early,
            "roundedCapitalChartYears": covered_rounded, "availableRoundedChartAccessions": available_charts,
            "fiveFiscalYearsOfActualSustainingFromOneCapitalChart": issuer_history["consecutive"] and len(covered_rounded) == 5,
        })
    return {"schemaVersion": 2, "mode": "cyclical-valero-dated-sustaining-investment-evidence",
            "dependencySha256": {CATALOG: catalog_sha, ANNUAL_STATEMENT_RECEIPT: statements_sha, **frozen}, "catalog": ref, "sources": sources,
            "policy": "Retain original actual capital categories, published display precision, and stated ownership scope. "
                      "Quarterly cash disclosure and annual chart evidence remain identified by their original source basis. "
                      "The June 2021 reconciliation is unavailable to the registered formations.",
            "quarters": quarterly, "septemberCapitalReconciliation": september, "decemberCapitalReconciliation": december,
            "retrospectiveSustainingBreakdown": later,
            "retrospectiveAnnualSustainingBreakdown": later_history,
            "capitalChartHistory": history, "annualReleaseChecks": release_checks,
            "quarters2019": quarterly_2019, "cashStatement2019": actual_2019,
            "comparisons2019": {
                "quarterlyNarrativeTotalMillions": reported_total2019,
                "cashStatementCapitalIncludingOtherViesMillions": consolidated2019,
                "cashStatementOtherViesMillions": other_vies2019,
                "quarterlyNarrativeSustainingMillions": sustained2019,
                "laterConsolidatedSustainingLessQuarterlyNarrativeMillions": (
                    later_history["2019"]["consolidatedSustainingMillions"] - sustained2019
                ),
            },
            "laterAttributableLessMarch2020DisplayMillions": revisions,
            "laterAttributableDisagreementsBeyondChartPrecision": [year for year, delta in revisions.items() if abs(delta) > 50],
            "comparisons": {"sumQuarterlyNarrativeTotalMillions": quarter_total, "sumQuarterlyNarrativeSustainingMillions": quarter_sustaining,
                            "otherViesFirstHalfMillions": other_vies_first_half,
                            "publishedAnnualTotalLessQuarterNarrativesMillions": annual_total - quarter_total,
                            "retrospectiveSustainingLessQuarterNarrativesMillions": later["consolidatedSustainingMillions"] - quarter_sustaining},
            "formations": coverage}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sources = parser.add_mutually_exclusive_group(required=True)
    sources.add_argument("--intake", type=Path)
    sources.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    expected = source_accessions()
    if args.intake:
        documents = {key: val for key, val in json.loads(args.intake.read_bytes()).items() if key in expected}
    else:
        documents = json.loads(args.source_receipt.read_bytes())["sources"]
    result = replay(documents)
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")
