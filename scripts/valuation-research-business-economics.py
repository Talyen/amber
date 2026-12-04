"""Freeze and compare operating growth, reinvestment, moat and adaptive valuations."""

import argparse
from datetime import date
import gzip
import json
import math
from pathlib import Path
import runpy
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-business-economics-registration.json"
RECEIPT = RESEARCH / "fair-value-business-economics-freeze.json"
NORMAL = runpy.run_path(str(Path(__file__).with_name("valuation-research-normalized-fundamentals.py")))
CALLS, EXPECTED, READ, HASH = (NORMAL[k] for k in ("CALLS", "EXPECTED", "READ", "HASH"))
FLOW = {
    "sales": ("RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet", "Revenues"),
    "op": ("OperatingIncomeLoss",),
    "gross": ("GrossProfit",),
    "costOfSales": ("CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold"),
    "research": ("ResearchAndDevelopmentExpense",),
    "acquisitions": ("PaymentsToAcquireBusinessesNetOfCashAcquired",),
}
STOCK = {
    "assets": ("Assets",),
    "liabilities": ("LiabilitiesCurrent",),
    "cash": ("CashAndCashEquivalentsAtCarryingValue",),
    "shortSecurities": ("ShortTermInvestments", "ShortTermInvestmentsAvailableForSale", "MarketableSecuritiesCurrent"),
    "currentDebt": ("DebtCurrent", "LongTermDebtAndFinanceLeaseObligationsCurrent", "LongTermDebtCurrent"),
    "shortBorrowings": ("ShortTermBorrowings",),
    "termDebt": ("LongTermDebtAndFinanceLeaseObligationsNoncurrent", "LongTermDebtNoncurrent", "LongTermDebt"),
}


VERIFIED_DEBT_TAGS = {
    **STOCK,
    "shortSecurities": (*STOCK["shortSecurities"], "AvailableForSaleSecuritiesDebtSecuritiesCurrent"),
    "currentDebt": (*STOCK["currentDebt"], "LongTermDebtAndCapitalLeaseObligationsCurrent", "NotesPayableCurrent"),
    "termDebt": ("LongTermDebtAndFinanceLeaseObligationsNoncurrent", "LongTermDebtNoncurrent",
                 "LongTermDebtAndCapitalLeaseObligations", "LongTermNotesPayable"),
    "allDebt": ("DebtLongtermAndShorttermCombinedAmount",),
    "allTermDebt": ("LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities",
                    "LongTermDebtAndFinanceLeaseObligationsIncludingCurrentMaturities"),
}


def verified_balance(facts, record):
    balances = {}
    tags_used = {}
    for field, tags in VERIFIED_DEBT_TAGS.items():
        for tag in tags:
            values = {x["val"] for x in facts.get(tag, {}).get("units", {}).get("USD", [])
                      if x["accn"] == record["accession"] and x["end"] == record["end"]
                      and not x.get("start") and x["filed"] <= record["filed"]}
            if len(values) == 1:
                value = next(iter(values))
                if value >= 0:
                    balances[field] = value
                    tags_used[field] = tag
                break
    if not {"assets", "cash", "liabilities"} <= balances.keys():
        return None
    current = balances.get("currentDebt")
    borrowing = balances.get("shortBorrowings", 0)
    includes_borrowing = tags_used.get("currentDebt") == "DebtCurrent"
    if current is None and "allDebt" in balances and "termDebt" in balances:
        current = balances["allDebt"] - balances["termDebt"]
        includes_borrowing = True
    if current is None and "allTermDebt" in balances and "termDebt" in balances:
        current = balances["allTermDebt"] - balances["termDebt"]
    if current is None:
        return None
    current = current if includes_borrowing else current + borrowing
    total = balances.get("allDebt")
    if total is None and "allTermDebt" in balances:
        total = balances["allTermDebt"] + borrowing
    if total is None and "termDebt" in balances:
        total = balances["termDebt"] + current
    if total is None or total < current or current < 0 or current > balances["liabilities"]:
        return None
    liquid = balances["cash"] + balances.get("shortSecurities", 0)
    return {"capital": balances["assets"] - liquid - balances["liabilities"] + current,
            "netDebt": total - liquid, "reportedDebt": total, "liquidAssets": liquid, "sourceTags": tags_used}


def annual_history(raw, formation, years, *, verified_debt=False):
    # Each period uses the earliest pre-formation 10-K that reported its assets.
    first_asset_filing = {}
    for tag in STOCK["assets"]:
        for fact in raw.get(tag, {}).get("units", {}).get("USD", []):
            if fact["form"] == "10-K" and fact["filed"] < formation and fact.get("start") is None:
                end = fact["end"]
                filing = (fact["filed"], fact["accn"])
                first_asset_filing[end] = min(filing, first_asset_filing.get(end, filing))

    ends = sorted(first_asset_filing, reverse=True)[:years]
    if not ends or (date.fromisoformat(formation) - date.fromisoformat(ends[0])).days > 470:
        return []
    for i in range(1, len(ends)):
        if not 345 <= (date.fromisoformat(ends[i - 1]) - date.fromisoformat(ends[i])).days <= 385:
            ends = ends[:i]
            break

    groups = {(end, *first_asset_filing[end]): {} for end in ends}
    for field, alternatives in (FLOW | STOCK).items():
        for rank, tag in enumerate(alternatives):
            for fact in raw.get(tag, {}).get("units", {}).get("USD", []):
                if fact["form"] != "10-K":
                    continue
                fields = groups.get((fact["end"], fact["filed"], fact["accn"]))
                if fields is None:
                    continue
                start = fact.get("start")
                if field in FLOW:
                    if start is None or not 345 <= (date.fromisoformat(fact["end"]) - date.fromisoformat(start)).days + 1 <= 385:
                        continue
                elif start is not None:
                    continue
                fields.setdefault(field, {}).setdefault(rank, set()).add((fact["val"], start))
    history = []
    for (end, filed, accession), fields in groups.items():
        record = {"end": end, "filed": filed, "accession": accession}
        for field, alternatives in fields.items():
            candidates = alternatives[min(alternatives)]
            if len(candidates) == 1:
                record[field], start = next(iter(candidates))
                if field == "sales":
                    record["start"] = start
        # Where flow span tags differ, do not combine disclosures for different fiscal years.
        for field in FLOW.keys() - {"sales"}:
            candidates = fields.get(field, {})
            if field in record and next(iter(candidates[min(candidates)]))[1] != record.get("start"):
                record.pop(field)
        if "gross" not in record and {"sales", "costOfSales"} <= record.keys():
            record["gross"] = record["sales"] - record["costOfSales"]
        if verified_debt:
            balance = verified_balance(raw, record)
            if balance:
                record.update(balance)
        elif {"assets", "liabilities", "cash"} <= record.keys():
            current = record.get("currentDebt", 0)
            # DebtCurrent already includes short borrowing; a term-only tag does not.
            if min(fields.get("currentDebt", {1: None})) > 0:
                current += record.get("shortBorrowings", 0)
            liquid = record["cash"] + record.get("shortSecurities", 0)
            record["capital"] = record["assets"] - liquid - record["liabilities"] + current
            record["netDebt"] = current + record.get("termDebt", 0) - liquid
        history.append(record)
    return history


def operating_economics(annual, rules, with_research=False):
    duration = rules["researchLifeYears"]
    required = (duration + 3) if with_research else 3
    if len(annual) < required:
        return None
    if with_research and any("research" not in f or f["research"] < 0 for f in annual[:required]):
        return None
    annual_current = annual[0]
    if any(not {"op", "sales", "capital", "netDebt"} <= f.keys() or min(f["op"], f["sales"], f["capital"]) <= 0 for f in annual[:3]):
        return None
    ebit, capital = [], []
    for i, statement in enumerate(annual[:3]):
        research = annual[i:i + duration]
        asset = sum(f["research"] * (duration - j) / duration for j, f in enumerate(research)) if with_research else 0
        amortization = statistics.fmean(f["research"] for f in annual[i + 1:i + duration + 1]) if with_research else 0
        expense = (statement["research"] - amortization) if with_research else 0
        ebit.append((statement["op"] + expense) * (1 - rules["taxRate"]))
        capital.append(statement["capital"] + asset)
    if min(ebit) <= 0:
        return None
    returns = [ebit[i] / capital[i + 1] for i in (0, 1)]
    net_investment = capital[0] - capital[-1]
    excess = net_investment > capital[-1] * 0.05
    incremental = (ebit[0] - ebit[-1]) / net_investment if excess else None
    reinvestment = max(0.0, min(rules["maxReinvestmentRate"], net_investment / sum(ebit[:2])))
    hurdle = rules["costOfCapital"]
    marginal = incremental if incremental is not None else hurdle
    marginal = max(rules["minMarginalReturn"], min(rules["maxMarginalReturn"], marginal))
    has_margin = all("gross" in f for f in annual[:3])
    gross = [f["gross"] / f["sales"] for f in annual[:3]] if has_margin else None
    margin_good = gross is not None and gross[0] >= gross[1] >= gross[2]
    moat = None if gross is None else sum(rate > hurdle for rate in returns) + int(margin_good)
    return {"startingNopat": statistics.fmean(ebit[:2]), "netDebt": annual_current["netDebt"], "returns": returns,
            "incrementalReturn": incremental, "marginalReturnAssumed": marginal, "reinvestmentRate": reinvestment,
            "grossMargins": gross, "moatScore": moat, "recentAcquisitionsCash": [f.get("acquisitions") for f in annual[:3]],
            "rdShareOfRevenue": annual_current.get("research", 0) / annual_current["sales"]}


def projected_equity(basis, shares, horizon, fade, rules):
    hurdle = rules["costOfCapital"]
    mature = rules["matureGrowth"]
    margin_return = basis["marginalReturnAssumed"]
    start_growth = min(rules["maxOperatingGrowth"], basis["reinvestmentRate"] * margin_return)
    earnings = basis["startingNopat"]
    operating_value = 0.0
    remaining = max(fade, horizon)
    for year in range(1, remaining + 1):
        fraction = max(0.0, 1 - (year - 1) / fade)
        growth = mature + fraction * (start_growth - mature)
        incremental_return = hurdle + fraction * (margin_return - hurdle)
        if year > horizon:
            cash = earnings * (1 - growth / incremental_return)
            operating_value += cash / (1 + hurdle) ** (year - horizon)
        earnings *= 1 + growth
    terminal_cash = earnings * (1 - mature / hurdle)
    operating_value += terminal_cash / (hurdle - mature) / (1 + hurdle) ** (remaining - horizon)
    return max(0.0, (operating_value - basis["netDebt"]) / shares)


def freeze(directory, cash_file, source):
    rules = READ(REGISTER)
    cash_frozen = READ(cash_file)
    cash_pin = READ(NORMAL["RECEIPT"])["objects"]["forecasts.json"]
    assert HASH(cash_file.read_bytes()) == cash_pin
    prices, originals = NORMAL["input_books"](directory)
    facts = {}
    for cik, digest in cash_frozen["sourceSha256ByCik"].items():
        raw = gzip.decompress((source / (cik + ".json.gz")).read_bytes())
        assert HASH(raw) == digest
        facts[cik] = json.loads(raw)["facts"].get("us-gaap", {})
    formations = {}
    for day, rows in sorted(prices.items()):
        source_rows = {r["issuerId"]: r for r in originals[day]}
        cash_rows = {r["issuerId"]: r["forecasts"] for r in cash_frozen["formations"][day]["rows"]}
        formations[day] = forecast_formation(day, rows, source_rows, cash_rows, facts, rules)
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()), "cashForecastSha256": cash_pin, "formations": formations}


def forecast_formation(day, rows, source_rows, cash_rows, facts, rules, *, verified_debt=False):
    enriched = []
    for row in rows:
        cik = row["issuerId"]
        fund = source_rows[cik]
        share = row["shareEvidence"]
        growth, multiple, annual = None, None, []
        if share and fund["facts"]:
            now, old = (fund["facts"][k] for k in ("current", "prior"))
            rates = [f["operatingIncome"] / f["days"] / share[key] * 365.2425
                     for key, f in (("current", now), ("prior", old))]
            if min(rates) > 0:
                growth = math.log(rates[0] / rates[1])
                multiple = row["price"] / statistics.fmean(rates)
            annual = annual_history(facts.get(cik, {}), day, rules["researchLifeYears"] + 3, verified_debt=verified_debt)
        book = operating_economics(annual, rules)
        research_book = operating_economics(annual, rules, with_research=True)
        if verified_debt:
            filing = fund["filing"]
            latest_balance = (verified_balance(facts.get(cik, {}), {**filing, "end": filing["periodEnd"]})
                              if filing is not None else None)
            book = ({**book, "netDebt": latest_balance["netDebt"], "latestBalance": latest_balance}
                    if book is not None and latest_balance is not None else None)
            research_book = ({**research_book, "netDebt": latest_balance["netDebt"]}
                             if research_book is not None and latest_balance is not None else None)
        enriched.append({**row, "signals": fund["signals"], "observedOperatingLogGrowth": growth, "currentMultiple": multiple,
                         "operatingEconomics": book, "researchEconomics": research_book, "annualRecords": annual})
    growths = [r["observedOperatingLogGrowth"] for r in enriched if r["observedOperatingLogGrowth"] is not None]
    medians = (statistics.median(growths), statistics.median(r["currentMultiple"] for r in enriched if r["currentMultiple"])) if len(growths) >= 8 else (None, None)
    for row in enriched:
        operating = row["operatingEconomics"]
        research = row["researchEconomics"]
        shares = row["shareEvidence"]["current"] if row["shareEvidence"] else None
        for horizon in rules["horizons"]:
            old = row["forecasts"][str(horizon)]
            estimates = dict.fromkeys(rules["models"])
            delta = None
            assert math.isclose(old["fixed10"], row["price"] * (1 + rules["marketPriceGrowth"]) ** horizon)
            if row["observedOperatingLogGrowth"] is not None and medians[0] is not None:
                cap = rules["maxRelativeOperatingLogGrowth"]
                delta = max(-cap, min(cap, row["observedOperatingLogGrowth"] - medians[0]))
                fade = 0.5 ** (1 / rules["operatingGrowthHalfLifeYears"])
                estimates["earningsGrowth"] = old["fixed10"] * math.exp(delta * (1 - fade ** horizon) / (1 - fade))
                estimates["growthAtReasonablePrice"] = estimates["earningsGrowth"] * (
                    medians[1] / row["currentMultiple"]) ** rules["medianMultipleLogWeight"]
            if operating:
                estimates["reinvestmentDcf"] = projected_equity(operating, shares, horizon, rules["baseFadeYears"], rules)
                if operating["moatScore"] is not None:
                    moat_fade = rules["moatFadeYears"] if operating["moatScore"] == 3 else rules["baseFadeYears"]
                    estimates["moatDcf"] = projected_equity(operating, shares, horizon, moat_fade, rules)
            if research:
                estimates["researchAdjustedDcf"] = projected_equity(research, shares, horizon, rules["baseFadeYears"], rules)
            cash = cash_rows[row["issuerId"]][str(horizon)]["normalizedOwnerCash"]
            moat = operating is not None and operating["moatScore"] == 3
            hurdle = rules["costOfCapital"]
            if moat and research and research["rdShareOfRevenue"] >= rules["materialResearchShareOfSales"] and (research["incrementalReturn"] or 0) > hurdle:
                route = "researchAdjustedDcf"
            elif moat and (operating["incrementalReturn"] or 0) > hurdle:
                route = "moatDcf"
            elif delta is not None and delta > 0:
                route = "growthAtReasonablePrice"
            elif cash is not None:
                route = "normalizedOwnerCash"
            else:
                route = "upsideProtected"
            available = [value for value in (estimates["growthAtReasonablePrice"],
                         estimates["moatDcf"] if estimates["moatDcf"] is not None else estimates["reinvestmentDcf"],
                         estimates["researchAdjustedDcf"], cash) if value is not None]
            estimates["adaptive"] = ({**old, **estimates, "normalizedOwnerCash": cash})[route]
            estimates["equalBlend"] = statistics.fmean(available) if available else old["upsideProtected"]
            healthy = (operating is not None and operating["netDebt"] <=
                       rules["healthDebtToOperatingIncomeCeiling"] * operating["startingNopat"] / (1 - rules["taxRate"]))
            row["balanceSheetHealthPass"] = healthy
            row["adaptiveRoute"] = route
            row["blendCount"] = len(available)
            old.update(estimates, normalizedOwnerCash=cash)
    return {"medianOperatingLogGrowth": medians[0], "medianMultiple": medians[1], "rows": enriched}


def run_score(directory, archive):
    rules = READ(REGISTER)
    frozen = READ(archive)
    assert frozen["registrationSha256"] == HASH(REGISTER.read_bytes())
    _, samples, _, _, _, _ = EXPECTED["validation_inputs"](directory)
    defs = READ(CALLS["REGISTRATION"])
    groups = {model: (model, "upsideProtected", "fixed10") for model in (*rules["models"], "normalizedOwnerCash")}
    groups["moatIncrement"] = ("moatDcf", "reinvestmentDcf", "upsideProtected", "fixed10")
    groups["healthyGrowingOperators"] = ("adaptive", "equalBlend", "upsideProtected", "fixed10")
    groups["applesToApples"] = ("adaptive", "equalBlend", "earningsGrowth", "growthAtReasonablePrice",
                               "reinvestmentDcf", "moatDcf", "normalizedOwnerCash", "upsideProtected", "fixed10")
    scores, events = {}, {}
    for group, models in groups.items():
        active = {**defs, "models": list(models)}
        reports = []
        for (day, horizon), sample in samples.items():
            frozen_rows = frozen["formations"][day]["rows"]
            NORMAL["verify_roster"](frozen_rows, sample["rows"], horizon)
            if not any(r["observedOperatingLogGrowth"] is not None or r["operatingEconomics"] for r in frozen_rows):
                continue
            rows = [r for r in frozen_rows if all(r["forecasts"][str(horizon)][model] is not None for model in models)
                    and (group != "healthyGrowingOperators" or r["balanceSheetHealthPass"])]
            marks = {r["ticker"]: None for r in frozen_rows} | {r["ticker"]: mark for r, mark in sample["matched"]}
            calls = CALLS["evaluate"](rows, {r["issuerId"]: r["signals"] for r in rows}, marks, horizon, active)
            measured = [{**r, "errors": {m: 100 * (r["forecasts"][str(horizon)][m] - marks[r["ticker"]]) / r["price"]
                                        for m in models}} for r in rows
                        if marks[r["ticker"]] is not None and r["signals"] is not None and r["signals"]["revenueGrowth"] > 0]
            reports.append({"formation": day, "horizon": horizon, "eligibleWeightShare": sum(r["weight"] for r in rows) / sum(r["weight"] for r in frozen_rows),
                            "matchedPriceErrors": EXPECTED["loss_summary"](measured, models) if measured else None, **calls})
        scores[group] = CALLS["summarize"](reports, active)
        for horizon, summary in scores[group].items():
            windows = [r["matchedPriceErrors"] for r in reports if str(r["horizon"]) == horizon and r["matchedPriceErrors"]]
            summary["priceErrors"] = {m: {
                "maePp": statistics.fmean(r[m]["absoluteErrorPp"] for r in windows),
                "rmsePp": math.sqrt(statistics.fmean(r[m]["msePpSquared"] for r in windows))}
                for m in models} if windows else None
        for report in reports:
            for segment in report["benchmarks"].values():
                segment["calls"] = [r for r in segment.pop("companies") if r["flaggedBy"]]
        events[group] = reports
    return {"role": rules["role"], "registrationSha256": frozen["registrationSha256"],
            "forecastSha256": HASH(archive.read_bytes()), "results": scores, "windows": events}


def forward_groups(rows, horizon, marks, call_rules):
    groups = {"primary": ("growthAtReasonablePrice", "earningsGrowth", "adaptive", "equalBlend", "upsideProtected"),
              "moatIncrement": ("moatDcf", "reinvestmentDcf"),
              "research": ("researchAdjustedDcf", "reinvestmentDcf"),
              "healthy": ("growthAtReasonablePrice", "adaptive", "equalBlend", "upsideProtected")}
    result = {}
    for name, models in groups.items():
        common = [r for r in rows if all(r["forecasts"][str(horizon)][m] is not None for m in models)
                  and (name != "healthy" or r["balanceSheetHealthPass"])]
        summary = CALLS["evaluate"](common, {r["issuerId"]: r["signals"] for r in common}, marks, horizon,
                                    {**call_rules, "models": list(models)})
        matched = [r for r in common if marks[r["ticker"]] is not None and r["signals"] and r["signals"]["revenueGrowth"] > 0]
        residuals = [{**r, "errors": {m: 100 * (r["forecasts"][str(horizon)][m] - marks[r["ticker"]]) / r["price"]
                                     for m in models}} for r in matched]
        result[name] = {**summary, "forecastCount": len(common), "priceErrors": EXPECTED["loss_summary"](residuals, models)
                        if residuals else None}
    return result


def forward(path, day, horizon, terminal, original_sha, baseline, marks):
    receipt = READ(RECEIPT)
    key = receipt["forward"]
    assert (day, horizon, terminal, original_sha) == (key["formation"], key["horizon"], key["terminal"], key["originalForecastSha256"])
    assert receipt["registeredAtUtc"] < key["scheduledCloseUtc"]
    assert HASH(path.read_bytes()) == receipt["objects"]["forecasts.json"]
    book = READ(path)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    rows = book["formations"][day]["rows"]
    NORMAL["verify_roster"](rows, baseline, horizon)
    return {"forecastSha256": receipt["objects"]["forecasts.json"],
            "groups": forward_groups(rows, horizon, marks, READ(CALLS["REGISTRATION"]))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("freeze", "score"))
    parser.add_argument("restored", type=Path)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--source", type=Path)
    args = parser.parse_args()
    print(json.dumps(freeze(args.restored, args.archive, args.source) if args.command == "freeze" else
                     run_score(args.restored, args.archive), indent=2))
