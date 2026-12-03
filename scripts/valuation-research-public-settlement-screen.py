"""Screen public payoff sources and measure merger-receipt timing in the frozen pilot."""

import argparse
import csv
from datetime import datetime
from decimal import Decimal
from itertools import combinations
import io
import json
from pathlib import Path
import runpy
from zipfile import ZipFile


delivery = runpy.run_path(str(Path(__file__).with_name("valuation-research-market-delivery.py")))
pilot, checksum, checked = (delivery[key] for key in ("PILOT", "checksum", "checked"))
control_name = "eligible-equal-weight"


def dec(value):
    return Decimal(str(value))


def timing_sensitivity():
    manifest_sha, registration_sha, reference_sha, faces, _, raw, threshold = delivery["reference_inputs"]()
    evidence = json.loads(raw)
    score = delivery["score"](raw)
    control = score["strategies"][control_name]
    frozen = control["documentedNetGrowthBounds"]
    manifest = json.loads(checked(pilot / "decision-v2/manifest.json", manifest_sha))
    policy = json.loads(checked(pilot / "policy.json", manifest["policySha256"]))["wealth"]
    entry_fee, exit_fee, reinvest_fee = (dec(policy[field]) / 10000 for field in (
        "entryBps", "exitBps", "reinvestmentBps"))
    execution, horizon = (datetime.fromisoformat(score[key].replace("Z", "+00:00"))
                          for key in ("scheduledEntryAt", "portfolioExitAt"))
    years = (horizon - execution).total_seconds() / (365.2425 * 86400)
    benchmark = evidence["cashReinvestmentBenchmark"]
    levels = {row["session"]: dec(row["close"]) for row in benchmark["levels"]}
    sessions = sorted(row["date"] for row in evidence["exchangeSchedule"]["sessions"]
                      if execution.date().isoformat() <= row["date"] <= horizon.date().isoformat())
    assert benchmark["id"] == "SPY" and len(sessions) == len(set(sessions)) == len(benchmark["levels"])
    assert sessions == sorted(levels) and levels[sessions[0]] == 1
    assert abs(levels[sessions[-1]] - dec(control["benchmarkGrowth"])) < Decimal("1e-12")
    factor = {day: levels[sessions[-1]] / levels[day] * (1 - exit_fee) / (1 + reinvest_fee) for day in sessions}
    receipt_path = pilot / "delisted-cash-wealth-receipt.json"
    receipt = receipt_path.read_bytes()
    disputes = json.loads(receipt)["positions"]
    milestone_path = pilot / "abiomed-timing-wealth-receipt.json"
    milestone = milestone_path.read_bytes()
    milestone_data = json.loads(milestone)
    weights = {row["securityId"]: dec(row["weight"]) for row in control["intended"]}
    rows = {}
    for row in evidence["rows"]:
        security = row["securityId"]
        if security not in weights or not row.get("documentedBounds") or not row.get("cashEntitlement"):
            continue
        bound = row["documentedBounds"]
        assert bound["lowerNetGrowth"] == 0
        ticker = faces[security]["ticker"]
        path = row["fromExecution"]
        events = path["actions"]
        closing, = [event for event in events if event["type"] == "exit"]
        entitlement = row["cashEntitlement"]
        amount, effective = dec(entitlement["dollarsPerOld"]), entitlement["session"]
        assert closing["session"] == effective and closing["cash"] == {"dollarsPerOld": entitlement["dollarsPerOld"]}
        assert not closing.get("successor") and not path["endQuotes"] and path["entry"]["session"] == sessions[0]
        assert amount > 0 and sessions[0] < effective < sessions[-1]
        lower_units = upper_units = 1 / (dec(path["entry"]["close"]) * (1 + entry_fee))
        for event in events:
            if event is closing:
                continue
            assert event["type"] == "dividend" and event["securityId"] == security and dec(event["amount"]) > 0
            if event["session"] <= sessions[0]:
                continue
            assert event["session"] < effective
            mark = event.get("reinvestAt")
            if mark:
                assert mark["session"] == event["session"]
                low = high = dec(mark["close"])
            else:
                price_range = disputes[ticker]["disputedDividendCloses"][event["session"]]
                low, high = dec(price_range["low"]), dec(price_range["high"])
            assert 0 < low <= high
            lower_units *= 1 + dec(event["amount"]) / (high * (1 + reinvest_fee))
            upper_units *= 1 + dec(event["amount"]) / (low * (1 + reinvest_fee))

        candidate = [factor[day] for day in sessions if day > effective]
        cvr = Decimal(0)
        if security == milestone_data["securityId"]:
            assert milestone_data["cashInterval"] == bound
            cvr = dec(milestone_data["unresolvedClinicalMilestoneCap"])
        largest_factor = max(Decimal(1), *candidate)
        reconstructed_upper = (amount + cvr) * upper_units * largest_factor
        assert abs(reconstructed_upper - dec(bound["upperNetGrowth"])) < Decimal("1e-12"), ticker
        rows[security] = {
            "ticker": ticker, "weight": weights[security], "cashPerOriginalShare": amount, "effectiveDate": effective,
            "candidate": candidate, "cashLower": amount * lower_units, "cashUpper": amount * upper_units,
            "uncertainCvrUpper": cvr * upper_units * largest_factor, "originalUpper": dec(bound["upperNetGrowth"]),
        }
    assert len(rows) == 7
    top_rankings_exposed = {
        key: sum(order["securityId"] in rows for order in strategy["intended"])
        for key, strategy in score["strategies"].items() if key != control_name
    }
    bounds = []

    def annual(wealth):
        return 100 * (float(wealth) ** (1 / years) - 1)

    def report(label, low, high):
        width = annual(high) - annual(low)
        return {"assumption": label, "lowerAnnualizedPct": annual(low), "upperAnnualizedPct": annual(high),
                "widthPctPoints": width, "withinMateriality": width < threshold}

    frozen_low, frozen_high = dec(frozen["lowerNetGrowth"]), dec(frozen["upperNetGrowth"])
    bounds.append(report("registered-recovery-interval", frozen_low, frozen_high))
    def conditional_bounds(records, limit):
        low, high = frozen_low, frozen_high
        for row in records:
            available = row["candidate"][:limit]
            if not available:
                raise ValueError("The assumed cash window contains no trading session")
            if limit is None or limit > len(row["candidate"]):
                available = [*available, Decimal(1)]
            low += row["weight"] * row["cashLower"] * min(available)
            high += row["weight"] * (row["cashUpper"] * max(available) + row["uncertainCvrUpper"] - row["originalUpper"])
        assert frozen_low <= low <= high <= frozen_high + Decimal("1e-12")
        return low, high

    candidates = list(rows.values())
    for limit in (None, 20, 5):
        label = "fixed-cash-received-by-exit" if limit is None else f"fixed-cash-reinvested-in-first-{limit}-sessions"
        bounds.append(report(label, *conditional_bounds(candidates, limit)))
    max_shared_sessions = min(len(row["candidate"]) for row in candidates)
    last_passing = 0
    for close_count in range(1, max_shared_sessions + 1):
        low, high = conditional_bounds(candidates, close_count)
        if annual(high) - annual(low) >= threshold:
            break
        last_passing = close_count
    smallest_20_session_set = None
    for count in range(1, len(candidates) + 1):
        widths = []
        for group in combinations(candidates, count):
            low, high = conditional_bounds(group, 20)
            widths.append(annual(high) - annual(low))
        if min(widths) < threshold:
            smallest_20_session_set = {"count": count, "bestPossibleWidthPctPoints": min(widths),
                                       "worstPossibleWidthPctPoints": max(widths)}
            break
    assert smallest_20_session_set is not None
    source = {
        "frozenDecisionSha256": manifest_sha, "qualificationRegistrationSha256": registration_sha,
        "outcomeReceiptSha256": reference_sha, "outcomeEvidenceSha256": checksum(raw),
        "disputedDividendPricesSha256": checksum(receipt), "contingentCashReceiptSha256": checksum(milestone),
    }
    return {"sources": source, "portfolioPositions": len(weights), "conditionalCashPositions": len(rows), "conditionalPositionsByRanking": top_rankings_exposed,
            "remainingPositionsWithFrozenRecoveryIntervals": sum(
                row["securityId"] in weights and bool(row.get("documentedBounds")) for row in evidence["rows"]) - len(rows),
            "materialWidthPctPoints": threshold, "intervals": bounds,
            "latestCommonPassingReinvestmentSession": last_passing,
            "sessionsTested": max_shared_sessions,
            "fewestPositionsForPassingTwentySessionSensitivity": smallest_20_session_set}, rows


def public_sources(directory, merger_rows):
    precedent = (directory / "precedent-export.csv").read_bytes()
    deals = list(csv.DictReader(io.StringIO(precedent.decode())))
    assert len({row["id"] for row in deals}) == len(deals)
    bounded_tickers = {row["ticker"] for row in merger_rows.values()}
    matching_deals = sorted({row["target_ticker"] for row in deals if row["target_ticker"] in bounded_tickers})
    dates = [row["announced_date"] for row in deals if row["announced_date"]]
    sample = directory / "historicaldata-sample.zip"
    with ZipFile(sample) as files:
        member, = [name for name in files.namelist() if name.startswith("day_by_symbol/TWTR_")]
        daily = list(csv.DictReader(io.StringIO(files.read(member).decode())))
    assert [row["date"] for row in daily] == sorted({row["date"] for row in daily})
    first, last = daily[0], daily[-1]
    assert last["date"] == "2022-10-27"
    cta = runpy.run_path(str(Path(__file__).with_name("valuation-research-cta-price-screen.py")))
    close = cta["primary_participant_closes"](directory / "20221027.csv.gz", last["date"])
    original_mark = close["quotes"]["TWTR"]
    assert close["bytes"] == 34_801_540
    assert dec(original_mark["close"]) == dec(last["close"]) and original_mark["venue"] == "NYSE"
    twtr, = [row for row in merger_rows.values() if row["ticker"] == "TWTR"]
    assert twtr["effectiveDate"] == last["date"]
    business_file = directory / "businessquant-actions.json"
    request = json.loads(business_file.read_bytes())
    assert "API key is missing" in request["metadata"]["note"]
    return {
        "PrecedentDB": {"exportSha256": checksum(precedent), "deals": len(deals),
                        "firstAnnounced": min(dates), "lastAnnounced": max(dates), "fixedCashExitTickerMatches": matching_deals,
                        "source": "https://precedentdb.vercel.app/api/export.csv"},
        "HistoricalData.net": {"exampleArchiveSha256": checksum(sample.read_bytes()),
                               "source": "https://historicaldata.net/file/stocks_sample_2022H2.zip",
                               "lastTwtrSession": last["date"], "firstTwtrSession": first["date"],
                               "lastTwtrClose": float(last["close"]), "twtrFiledCashPerShare": float(twtr["cashPerOriginalShare"]),
                               "csvFields": list(last), "ctaSummarySha256": close["sourceSha256"],
                               "ctaSource": "https://ftp.nyse.com/cts_summary_files/CTA.Summary.EODSUM.20221027.csv"},
        "Business Quant": {"responseSha256": checksum(business_file.read_bytes()), "publicRequest": "api-key-required",
                           "source": "https://businessquant.com/docs/api/corporate-actions"},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    args = parser.parse_args()
    sensitivity, merger_rows = timing_sensitivity()
    print(json.dumps({
        "schemaVersion": 1, "scope": "Public source probes and conditional settlement sensitivity on the frozen June 2020 pilot.",
        "runnerSha256": checksum(Path(__file__).read_bytes()), "publicSources": public_sources(args.sources, merger_rows),
        "sensitivity": sensitivity, "qualificationChanged": False,
    }, indent=2))
