"""Measure the dated shortlist's sensitivity to the starting sales base."""

import argparse
from datetime import date, datetime, timedelta
import gzip
from hashlib import sha256
import json
from math import isclose
from pathlib import Path

RESEARCH = Path(__file__).resolve().parents[1] / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-shortlist-trailing-sales-registration.json"
REVENUE_TAGS = (
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "RevenueFromContractWithCustomerIncludingAssessedTax",
    "Revenues",
    "SalesRevenueNet",
)


def digest(raw):
    return sha256(raw).hexdigest()


def verified(raw, expected):
    assert digest(raw) == expected, expected
    return json.loads(raw)


def next_day(day):
    return (date.fromisoformat(day) + timedelta(days=1)).isoformat()


def days(start, end):
    return (date.fromisoformat(end) - date.fromisoformat(start)).days + 1


def filing_catalog(catalog, cutoff):
    recent = catalog["filings"]["recent"]
    return [
        {"accession": accession, "form": form, "periodEnd": end, "filed": filed, "acceptedAt": accepted}
        for accession, form, end, filed, accepted in zip(
            recent["accessionNumber"], recent["form"], recent["reportDate"],
            recent["filingDate"], recent["acceptanceDateTime"], strict=True)
        if form in {"10-K", "10-Q"} and datetime.fromisoformat(accepted) <= cutoff
    ]


def revenue(facts, filing, starts):
    return {
        item["val"]
        for item in facts
        if item.get("start") in starts and item["end"] == filing["periodEnd"]
        and item["accn"] == filing["accession"] and item["form"] == filing["form"] and item["filed"] == filing["filed"]
    }


def original_sales(company, packet, hashes, cutoff):
    issuer = company["issuerId"]
    records = {}
    for family in ("catalogs", "facts"):
        name = f"{family}/{issuer}.json.gz"
        records[family] = verified(gzip.decompress((packet / name).read_bytes()), hashes[name])
        assert str(records[family]["cik"]).zfill(10) == issuer
    filings = filing_catalog(records["catalogs"], cutoff)
    latest, = [f for f in filings if f["accession"] == company["filing"]["accession"]]
    assert all(latest[k] == company["filing"][k] for k in ("form", "periodEnd", "filed"))
    assert datetime.fromisoformat(latest["acceptedAt"]) == datetime.fromisoformat(company["filing"]["acceptedAt"])
    end = latest["periodEnd"]
    if latest["form"] == "10-K":
        annual = latest
    else:
        annual = max(
            (f for f in filings if f["form"] == "10-K" and f["periodEnd"] < end
             and datetime.fromisoformat(f["acceptedAt"]) < datetime.fromisoformat(latest["acceptedAt"])),
            key=lambda f: (f["periodEnd"], -datetime.fromisoformat(f["acceptedAt"]).timestamp()),
        )
    for tag in REVENUE_TAGS:
        values = records["facts"]["facts"]["us-gaap"].get(tag, {}).get("units", {}).get("USD", [])
        starts = {v["start"] for v in values if "start" in v and v["end"] == annual["periodEnd"]
                  and v["accn"] == annual["accession"] and 345 <= days(v["start"], v["end"]) <= 385}
        if not starts:
            continue
        annual_start, = starts
        annual_sales, = revenue(values, annual, starts)
        evidence = {"revenueTag": tag, "annualAccession": annual["accession"], "annualRevenueUsd": annual_sales}
        if latest["form"] == "10-K":
            return annual_sales, evidence
        start = next_day(annual["periodEnd"])
        current_sales = revenue(values, latest, {start})
        prior_ends = {
            v["end"] for v in values if v.get("start") == annual_start and v["accn"] == latest["accession"]
            and 345 <= days(v["end"], end) - 1 <= 385
            and abs(days(start, end) - days(annual_start, v["end"])) <= 7
        }
        if not current_sales or not prior_ends:
            continue
        current, = current_sales
        prior_end, = prior_ends
        prior, = revenue(values, latest | {"periodEnd": prior_end}, {annual_start})
        assert min(annual_sales, current, prior) > 0
        return annual_sales + current - prior, evidence | {
            "quarterlyAccession": latest["accession"],
            "currentYearToDateRevenueUsd": current,
            "priorComparableYearToDateRevenueUsd": prior,
        }
    raise ValueError(f"No comparable reported sales for {company['ticker']}")


def compare(packet):
    registration = REGISTRATION.read_bytes()
    rules = json.loads(registration)
    inputs = {n: verified((RESEARCH / n).read_bytes(), h) for n, h in rules["inputs"].items()}
    snapshot = inputs[f"company-decisions-{rules['snapshot']}.json"]
    assert snapshot["formation"] == rules["snapshot"]
    cutoff = datetime.fromisoformat(snapshot["sources"]["screenRegistration"]["cutoffUtc"])
    refresh = inputs["operating-company-december-refresh-receipt.json"]
    blend = inputs["fair-value-capped-transfer-registration.json"]["candidates"]["equalBlendCappedAt40Pct"]
    nvidia = inputs["fair-value-nvidia-filing-audit-receipt.json"]
    h = rules["horizon"]
    capes = inputs["fair-value-market-cape-calendar.json"]["months"][snapshot["formation"][:7]]["multipliers"]
    stress = inputs["fair-value-shortlist-stress-registration.json"]["combinedValuationStress"]
    factor = capes[str(h)] * ((1 - stress["annualValueHaircut"]) / (1 + stress["additionalAnnualDilution"])) ** h
    report = {}
    for company in snapshot["companies"]:
        if not company["healthyGrowth"]:
            continue
        ticker = company["ticker"]
        price = company["formationPrice"]
        forecasts = company["horizons"][str(h)]["forecasts"]
        lead = forecasts["upsideProtected"]["horizonPrice"]
        growth = forecasts["growthAtReasonablePrice"]["horizonPrice"]
        if lead is None:
            continue
        cap = price * blend["adjustmentCapAsShareOfFormationPrice"]
        value = lead if growth is None else lead + max(-cap, min(cap, blend["growthWeight"] * (growth - lead)))
        hurdle = price * (1 + snapshot["benchmarkRates"][0]) ** h / (1 - snapshot["discount"])
        if value < hurdle:
            continue
        existing = company["annualizedRevenueBase"]
        if ticker == "NVDA":
            assert company["sourceTier"] == "provisional-earnings-release" and nvidia["snapshot"] == snapshot["formation"]
            assert isclose(existing, nvidia["existingQuarterAnnualizedSalesBaseUsd"])
            trailing, evidence = nvidia["trailingRevenueUsd"], {"separateFilingAuditReportSha256": nvidia["objects"]["report.json"]}
        else:
            trailing, evidence = original_sales(company, packet, snapshot["sources"]["publicPacket"], cutoff)
        assert trailing > 0
        scenario = company["horizons"][str(h)]["underwriting"].get("fiveYearGrowthCompressedExit")
        assessment = None
        if scenario:
            terminal = scenario["requiredTerminalRevenueAtNormalizedMargin"]
            original_growth = scenario["requiredAnnualRevenueGrowthAtNormalizedMargin"]
            original_ceiling = scenario["quoteThresholdFor20PctDiscount"]
            assert isclose(original_growth, (terminal / existing) ** (1 / h) - 1)
            assert (original_ceiling >= price) == scenario["clearsDiscountAtReportedSalesGrowth"]
            new_growth = (terminal / trailing) ** (1 / h) - 1
            if ticker == "NVDA":
                assert isclose(new_growth, nvidia["requiredSalesCagrFromTrailingRevenue"])
            new_ceiling = original_ceiling * trailing / existing
            assessment = {
                "requiredTerminalRevenueUsd": terminal,
                "existingRequiredAnnualSalesGrowth": original_growth,
                "trailingRequiredAnnualSalesGrowth": new_growth,
                "existingEntryCeilingUsd": original_ceiling,
                "trailingEntryCeilingUsd": new_ceiling,
                "existingOperatingStressPass": original_ceiling >= price,
                "trailingOperatingStressPass": new_ceiling >= price,
            }
        report[ticker] = {"snapshotPriceUsd": price, "existingAnnualizedRevenueBaseUsd": existing,
                          "trailingRevenueUsd": trailing, "salesEvidence": evidence,
                          "valuationStressPass": value * factor >= hurdle, "compressedExit": assessment}
    assert report.keys() == set(refresh["fiveYearCappedBlend"]["calls"])
    both = {
        key: sorted(ticker for ticker, item in report.items() if item["valuationStressPass"]
                    and item["compressedExit"] and item["compressedExit"][f"{key}OperatingStressPass"])
        for key in ("existing", "trailing")
    }
    return {"registrationSha256": digest(registration), "snapshot": snapshot["formation"], "horizon": h,
            "clearsBothStressTests": both, "companies": report}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    print(json.dumps(compare(parser.parse_args().packet), indent=2, sort_keys=True, allow_nan=False))
