"""Make dated company-level valuation calls from the public large-cap source packet."""

import argparse
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from decimal import Decimal
import gzip
import json
import math
from pathlib import Path
import runpy
import statistics
from xml.etree import ElementTree
from zipfile import ZipFile
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-current-stock-screen-2026-11-30-registration.json"
ECONOMICS = runpy.run_path(str(Path(__file__).with_name("valuation-research-business-economics.py")))
INCUMBENT = runpy.run_path(str(Path(__file__).with_name("valuation-research-december-2020-formation.py")))
NORMAL = ECONOMICS["NORMAL"]
OPERATING = INCUMBENT["OPERATING"]
EARLIER = INCUMBENT["FUND"]
POWER = EARLIER["POWER"]
READ, HASH = INCUMBENT["READ"], INCUMBENT["HASH"]
ZONE = ZoneInfo("America/New_York")
REVENUE = ("RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet", "Revenues",
           "RegulatedAndUnregulatedOperatingRevenue", "OperatingRevenue",
           "RevenueFromContractWithCustomerIncludingAssessedTax")
EARNINGS = ("NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic")


def sponsor_holdings(sponsor_file, *, include_sedol=False):
    positions = {}
    observed, valid_header = None, False
    with ZipFile(sponsor_file) as workbook:
        strings = ["".join(el.itertext()) for el in ElementTree.fromstring(workbook.read("xl/sharedStrings.xml"))]
        sheet = ElementTree.fromstring(workbook.read("xl/worksheets/sheet1.xml"))
        for row in sheet.findall(".//{*}row"):
            fields = {c.get("r").rstrip("0123456789"): strings[int(c.findtext("{*}v"))] if c.get("t") == "s" else c.findtext("{*}v")
                      for c in row if c.findtext("{*}v") is not None}
            if row.get("r") == "3":
                observed = datetime.strptime(fields["B"], "As of %d-%b-%Y").date().isoformat()
            if row.get("r") == "5":
                valid_header = [fields[i] for i in "BCEGH"] == ["Ticker", "Identifier", "Weight", "Shares Held", "Local Currency"]
                valid_header = valid_header and (not include_sedol or fields.get("D") == "SEDOL")
            if int(row.get("r")) >= 6 and {"A", "B", "C", "E", "G"} <= fields.keys() and fields.get("H") == "USD":
                positions[fields["C"]] = {"issuerName": fields["A"], "shareTicker": fields["B"],
                                           "fundWeightPctNow": float(fields["E"]), "fundShares": float(fields["G"])}
                if include_sedol:
                    positions[fields["C"]]["sedol"] = fields.get("D")
    if not observed or not valid_header or not positions:
        raise ValueError("The State Street workbook lacks a dated SPY holdings table.")
    return observed, positions


def sponsor_positions(sponsor_file, day):
    observed, positions = sponsor_holdings(sponsor_file)
    if observed != day:
        raise ValueError(f"State Street holdings are dated {observed}; the close archive is dated {day}.")
    return positions


def sponsor_roster(class_path, sponsor_file, day, limit):
    positions = sponsor_positions(sponsor_file, day)
    classes = [row | positions[row["cusip"]] for row in READ(class_path)
               if row["cik"] and row["ticker"] and row["cusip"] in positions]
    by_cik = defaultdict(list)
    for row in classes:
        assert row["ticker"] == row["shareTicker"].replace(".", "-")
        if row["fundWeightPctNow"] > 0 and row["fundShares"] > 0:
            by_cik[row["cik"]].append(row)
    # Choose the largest listed class and retain the size of all joined classes.
    issuers = [max(group, key=lambda r: r["fundWeightPctNow"]) |
               {"fundIssuerPct": sum(r["fundWeightPctNow"] for r in group)} for group in by_cik.values()]
    return sorted(issuers, key=lambda r: -r["fundIssuerPct"])[:limit]


def read_source(folder, name, hashes):
    path = folder / (name + ".json.gz")
    if not path.is_file():
        return None
    raw = gzip.decompress(path.read_bytes())
    hashes[str(path.relative_to(folder.parent))] = HASH(raw)
    return json.loads(raw)


def quote(ticker, document, day, underlying_start, position, fund_assets, dividend=None):
    if not document or not document["chart"]["result"]:
        return None, "matching-daily-price-unavailable"
    chart, = document["chart"]["result"]
    if chart["meta"]["symbol"] != ticker or chart["meta"]["currency"] != "USD":
        return None, "daily-price-identity-conflict"
    def session(value):
        return datetime.fromtimestamp(value, ZONE).date().isoformat()
    marks = dict(zip(map(session, chart["timestamp"]), chart["indicators"]["quote"][0]["close"], strict=True))
    closing = marks.get(day)
    if closing is None or closing <= 0:
        return None, "same-session-price-unavailable"
    close = float(Decimal(str(closing)).quantize(Decimal("0.01")))
    expected = fund_assets * position["fundWeightPctNow"] / (100 * position["fundShares"])
    cash_adjustment = dividend if abs(close - expected) > 0.02 else None
    if cash_adjustment and cash_adjustment["amountUsd"] >= 0.25 * close:
        return None, "sponsor-implied-price-conflict"
    comparable = expected + cash_adjustment["amountUsd"] if cash_adjustment else expected
    if abs(close - comparable) > 0.02:
        return None, "sponsor-implied-price-conflict"
    cta = position["ctaCloseLead"]
    if position["exchange"] == "NYSE" and cta != close:
        return None, "cta-price-conflict"
    if min(marks) > underlying_start or any(underlying_start < session(x["date"]) <= day
            for key, items in chart.get("events", {}).items() if key != "dividends" for x in items.values()):
        return None, "filed-share-basis-needs-reconciliation"
    return {"close": close, "sponsorImpliedClose": expected, "ctaClose": cta, "sourceType":
            "daily-plus-cta-and-sponsor" if cta is not None else "daily-plus-sponsor",
            **({"sponsorCashDividendReconciliation": cash_adjustment} if cash_adjustment else {})}, None


def filing_catalog(document, cutoff):
    catalog = document["filings"]["recent"]
    eligible = []
    amended = set()
    for i, form in enumerate(catalog["form"]):
        if form not in ("10-K", "10-Q", "10-K/A", "10-Q/A") or not catalog["acceptanceDateTime"][i]:
            continue
        accepted = datetime.fromisoformat(catalog["acceptanceDateTime"][i].replace("Z", "+00:00"))
        if accepted >= cutoff or catalog["filingDate"][i] > cutoff.astimezone(ZONE).date().isoformat():
            continue
        period = catalog["reportDate"][i]
        if form.endswith("/A"):
            amended.add(period)
        else:
            eligible.append({"accession": catalog["accessionNumber"][i], "acceptedAt": accepted.isoformat(),
                             "filed": catalog["filingDate"][i], "form": form, "periodEnd": period,
                             "document": catalog["primaryDocument"][i]})
    if not eligible:
        return None
    filing = max(eligible, key=lambda row: (row["periodEnd"], row["acceptedAt"]))
    return filing if filing["periodEnd"] not in amended else None


def filing_inputs(fact_tree, filing, day, supplemental_periods=None):
    op = "OperatingIncomeLoss"
    known = EARLIER["FINANCE"]
    facts = {tag: [row for row in fact_tree.get(tag, {}).get("units", {}).get("USD", [])
                   if row["accn"] == filing["accession"]] for tag in (*REVENUE, op, *EARNINGS, "Assets", *known)}
    periods = POWER["comparable_facts"]({"facts": {tag: facts[tag] for tag in (*REVENUE, op)}}, filing, day)
    periods = periods or supplemental_periods
    def balance(tag):
        observed = {f["val"] for f in facts[tag] if f["end"] == filing["periodEnd"] and not f.get("start") and f["filed"] <= day}
        return next(iter(observed)) if len(observed) == 1 else None
    assets = balance("Assets")
    amount, tag = max((balance(k) or 0, k) for k in known)
    exposure = {}
    if assets and 0 < amount <= assets:
        exposure["financingExposure"] = {"accession": filing["accession"], "filedAt": filing["filed"],
                                         "periodEnd": filing["periodEnd"], "tags": [tag], "assetShare": amount / assets}
    if periods is None:
        return None, None, None, exposure
    active = periods["current"]
    net = next((v for k in EARNINGS if (v := POWER["unique_fact"]([f for f in facts[k] if f.get("start") and f["filed"] <= day],
                                                                 (active["start"], active["end"]))) is not None), None)
    shares = OPERATING["share_change"]({"facts": periods, "filing": filing},
                                       fact_tree.get(OPERATING["SHARES_TAG"], {}).get("units", {}).get("shares", []), day)
    return periods, shares, net, exposure


def normalized_cash(day, rows, originals, annual_facts):
    rules = READ(NORMAL["REGISTRATION"])
    margin = {}
    for row in rows:
        cik = row["issuerId"]
        periods = NORMAL["annual_cash_margins"](annual_facts[cik], day, rules)
        if periods:
            active = originals[cik]["facts"]["current"]
            margin[cik] = active["revenue"] / active["days"] * 365.2425 / row["shareEvidence"]["current"] * statistics.median(
                p["ownerCashMargin"] for p in periods)
    multiples = [r["price"] / margin[r["issuerId"]] for r in rows if margin.get(r["issuerId"], 0) > 0]
    peer = statistics.median(multiples) if len(multiples) >= rules["minimumPeerIssuers"] else None
    growth = READ(ECONOMICS["CALLS"]["REGISTRATION"])["benchmarkRates"][0]
    estimates = {}
    for row in rows:
        relative = max(-rules["maxRelativeAnnualLogGrowth"], min(rules["maxRelativeAnnualLogGrowth"], row["features"][0]))
        f = rules["growthPersistence"]
        share_cash = margin.get(row["issuerId"])
        estimates[row["issuerId"]] = {str(h): {"normalizedOwnerCash": share_cash * peer * (1 + growth) ** h *
                                                  math.exp(relative * (1 - f ** h) / (1 - f))
                                                  if peer and share_cash and share_cash > 0 else None}
                                      for h in (3, 5, 7)}
    return estimates


def annual_operating_growth(row, fact_tree, day):
    records = row["annualRecords"]
    if len(records) < 2 or any(not {"op", "start"} <= r.keys() or r["op"] <= 0 for r in records[:2]):
        return None
    latest = records[0]
    accession = latest["accession"]
    all_shares = fact_tree.get(OPERATING["SHARES_TAG"], {}).get("units", {}).get("shares", [])
    available = [r for r in all_shares if r["accn"] == accession and r["filed"] < day and r.get("start")]
    earnings = [r["op"] / ((date.fromisoformat(r["end"]) - date.fromisoformat(r["start"])).days + 1)
                for r in records[:2]]
    shares = [POWER["unique_fact"](available, (r["start"], r["end"])) for r in records[:2]]
    if any(n is None or n <= 0 for n in shares):
        return None
    return math.log((earnings[0] / shares[0]) / (earnings[1] / shares[1]))


def balance_sheet_health(row, raw, rules):
    annual = row["annualRecords"][:3]
    if len(annual) != 3 or any(f.get("op", 0) <= 0 for f in annual):
        return {"status": "incomplete-operating-history", "pass": False}
    operating = row["operatingEconomics"]
    latest = row["filing"]
    if latest is None:
        return {"status": "missing-filing-provenance", "pass": False}
    if operating and "latestBalance" in operating:
        debt = operating["latestBalance"]["netDebt"]
        source = "reconciled-net-debt"
    else:
        # Interest-bearing debt cannot exceed all reported liabilities. This
        # bound allows a health decision even if total debt is not tagged.
        values = {}
        for field in ("Liabilities", "CashAndCashEquivalentsAtCarryingValue"):
            items = {r["val"] for r in raw.get(field, {}).get("units", {}).get("USD", [])
                     if r["accn"] == latest["accession"] and r["end"] == latest["periodEnd"]
                     and not r.get("start") and r["filed"] <= latest["filed"]}
            if len(items) == 1:
                values[field] = next(iter(items))
        if len(values) != 2 or min(values.values()) < 0:
            return {"status": "incomplete-verified-debt", "pass": False}
        debt = values["Liabilities"] - values["CashAndCashEquivalentsAtCarryingValue"]
        source = "net-debt-upper-bound-from-total-liabilities"
    comparison = debt / statistics.fmean(f["op"] for f in annual[:2])
    return {"status": source, "ratio": comparison, "pass": comparison <= rules["healthDebtToOperatingIncomeCeiling"]}


def growth_comparisons(book, raw_facts, day):
    growth_rules = READ(ECONOMICS["REGISTER"])
    available = [r for r in book["rows"] if r["observedOperatingLogGrowth"] is not None]
    long_growth = {r["issuerId"]: annual_operating_growth(r, raw_facts[r["issuerId"]], day) for r in available}
    common = [r for r in available if long_growth[r["issuerId"]] is not None]
    mixed = {r["issuerId"]: statistics.fmean((r["observedOperatingLogGrowth"], long_growth[r["issuerId"]])) for r in common}
    blend_median = statistics.median(mixed.values()) if mixed else None
    return long_growth, mixed, blend_median


def longer_period_discounts(row, peer_multiple, long_basis, blend_median, growth_rules):
    horizons = growth_rules["horizons"]
    if long_basis is None:
        return dict.fromkeys(str(h) for h in horizons)
    price = row["price"]
    nominal = growth_rules["marketPriceGrowth"]
    multiple_anchor = (peer_multiple / row["currentMultiple"]) ** growth_rules["medianMultipleLogWeight"]
    fade = 0.5 ** (1 / growth_rules["operatingGrowthHalfLifeYears"])
    cap = growth_rules["maxRelativeOperatingLogGrowth"]
    delta = max(-cap, min(cap, long_basis - blend_median))
    values = {}
    for h in horizons:
        reference = price * (1 + nominal) ** h
        sensitivity = reference * math.exp(delta * (1 - fade ** h) / (1 - fade)) * multiple_anchor
        values[str(h)] = 1 - reference / sensitivity
    return values


def company_summary(book, raw_facts, day):
    growth_rules = READ(ECONOMICS["REGISTER"])
    threshold = READ(ECONOMICS["CALLS"]["REGISTRATION"])["minimumDiscount"]
    long_growth, mixed, blend_median = growth_comparisons(book, raw_facts, day)
    forecast_median = book["medianOperatingLogGrowth"]
    discount_calls = []
    eligible = []
    for row in book["rows"]:
        signal = row["signals"]
        health = balance_sheet_health(row, raw_facts[row["issuerId"]], growth_rules)
        row["screenHealth"] = health
        if signal is None or signal["revenueGrowth"] <= 0 or not health["pass"]:
            continue
        eligible.append(row)
        price = row["price"]
        forecasts = row["forecasts"]
        primary_name = "growthAtReasonablePrice"
        mark = forecasts["5"][primary_name]
        if mark is None or 1 - forecasts["5"]["fixed10"] / mark < threshold:
            continue
        operator = row["operatingEconomics"] or {}
        cik = row["issuerId"]
        stress = longer_period_discounts(row, book["medianMultiple"], mixed.get(cik), blend_median, growth_rules)
        five_year_discounts = {name: 1 - forecasts["5"]["fixed10"] / value if value and value > 0 else None
                               for name, value in forecasts["5"].items() if name in (
                                   *growth_rules["models"], "normalizedOwnerCash", "upsideProtected")}
        comparable_security = row["securityId"]
        accession = row["filing"]["accession"]
        sector_note = ("A one-period operating growth rate hit the model's cap." if
                       abs(row["observedOperatingLogGrowth"] - forecast_median) >= growth_rules["maxRelativeOperatingLogGrowth"] else None)
        discount_calls.append({"ticker": row["ticker"], "issuerId": cik, "securityId": comparable_security, "name": row["name"],
                               "originalFiling": f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}/{row['filing']['document']}",
                               "reportPeriod": row["filing"]["periodEnd"], "price": price, "priceEvidence": row["priceEvidence"],
                               "approxMarketCapUsd": row["weight"], "quarterOrFiscalYearRevenueGrowth": math.expm1(signal["revenueGrowth"]),
                               "latestOperatingEarningsPerShareGrowth": math.expm1(row["observedOperatingLogGrowth"]),
                               "annualOperatingEarningsPerShareGrowth": math.expm1(long_growth[cik]) if long_growth[cik] is not None else None,
                               "grossMarginsNewestFirst": operator.get("grossMargins"), "returnsOnCapitalNewestFirst": operator.get("returns"),
                               "health": health, "operatingEarningsMultiple": row["currentMultiple"], "moatProxyScore": operator.get("moatScore"),
                               "approachChosenByAdaptiveModel": row["adaptiveRoute"],
                               "estimatedFairValues": {str(h): forecasts[str(h)][primary_name] for h in growth_rules["horizons"]},
                               "discountAtEachHorizon": {str(h): 1 - forecasts[str(h)]["fixed10"] / forecasts[str(h)][primary_name]
                                                         for h in growth_rules["horizons"]},
                               "fiveYearDiscountByApproach": five_year_discounts, "longPeriodSensitivityDiscounts": stress,
                               "fiveYearBuyThresholdUnderLongPeriodSensitivity": price * (1 - threshold) / (1 - stress["5"])
                                                                                if stress["5"] is not None else None,
                               "growthBoundNote": sector_note})
    return {"healthyGrowingEligible": len(eligible), "annualComparisonCoverage": len(mixed),
            "callsAtPrimaryThreshold": sorted(discount_calls, key=lambda row: -row["discountAtEachHorizon"]["5"])}


def run(directory, class_path, sponsor_file, *, earnings_releases=None, dividends=None, registration=REGISTER,
        original_statements=None, original_share_counts=None):
    rules = READ(registration)
    day = rules["formation"]
    cutoff = datetime.fromisoformat(rules["cutoffUtc"].replace("Z", "+00:00"))
    assert cutoff.tzinfo is not None and cutoff.astimezone(ZONE).date().isoformat() == day
    assert HASH(class_path.read_bytes()) == rules["classLedgerSha256"]
    assert HASH(sponsor_file.read_bytes()) == rules["sponsorSha256"]
    for name, digest in rules["modelInputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == digest
    positions = sponsor_roster(class_path, sponsor_file, day, rules["issuerLimit"])
    if original_statements:
        supplement = runpy.run_path(str(Path(__file__).with_name("valuation-research-statement-coverage.py")))
        statement_manifest = original_statements / "sources.json"
        if HASH(statement_manifest.read_bytes()) != rules["originalStatementsSha256"]:
            raise ValueError("The original statement manifest differs from the dated registration.")
        statement_sources = READ(statement_manifest)
    share_sources = {}
    if original_share_counts:
        share_recovery = runpy.run_path(str(Path(__file__).with_name("valuation-research-share-recovery.py")))
        share_manifest = original_share_counts / "sources.json"
        if HASH(share_manifest.read_bytes()) != rules["originalShareCountsSha256"]:
            raise ValueError("The original share-count manifest differs from the dated registration.")
        share_sources = READ(share_manifest)
    unused_share_sources = set(share_sources)
    fund_assets = statistics.median(r["ctaCloseLead"] * r["fundShares"] / (r["fundWeightPctNow"] / 100)
                                    for r in positions if r["ctaCloseLead"])
    joined, raw_facts, originals, withheld, hashes = [], {}, {}, [], {}
    for r in positions:
        cik = r["cik"]
        catalog = read_source(directory / "catalogs", cik, hashes)
        facts = read_source(directory / "facts", cik, hashes)
        daily = read_source(directory / "chart", r["ticker"], hashes)
        base = {"issuerId": cik, "ticker": r["ticker"], "name": r["issuerName"], "securityId": r["securityId"],
                "fundWeightPct": r["fundIssuerPct"]}
        if not catalog or not facts or int(cik) != int(catalog["cik"]) or int(cik) != int(facts["cik"]):
            withheld.append({**base, "reason": "company-source-unavailable"})
            continue
        filing = filing_catalog(catalog, cutoff)
        release = (earnings_releases or {}).get(cik)
        stale = not filing or (date.fromisoformat(day) - date.fromisoformat(filing["periodEnd"])).days > rules["maxFilingAgeDays"]
        if stale and release is None:
            withheld.append({**base, "reason": "periodic-filing-not-current", "filing": filing})
            continue
        tree = facts["facts"].get("us-gaap", {})
        if stale:
            filing = release["filing"]
            periods, shares, net, exposure = (release[k] for k in ("periods", "shares", "netIncome", "exposure"))
            for tag, fact in release["balanceFacts"].items():
                units = tree.setdefault(tag, {}).setdefault("units", {})
                units.setdefault("USD", []).append(fact)
        else:
            periods, shares, net, exposure = filing_inputs(tree, filing, day)
            if not periods and original_statements and cik in statement_sources:
                result = supplement["verified_supplement"](original_statements, statement_sources[cik],
                                                           base | {"filing": filing}, day)
                if result:
                    periods, shares, net, exposure = filing_inputs(tree, filing, day, result["periods"])
                    filing = filing | {"operatingStatementEvidence": {
                        "roles": result["statementRoles"], "sources": result["sources"]}}
            if cik in share_sources:
                if not periods or net is None:
                    raise ValueError(f"The original share count for {r['ticker']} requires comparable filed earnings.")
                entry = share_sources[cik]
                assert entry["ticker"] == r["ticker"]
                tag = OPERATING["SHARES_TAG"]
                share_units = tree.setdefault(tag, {}).setdefault("units", {})
                share_units["shares"] = share_recovery["recover"](
                    original_share_counts, entry, cik, filing, periods, share_units.get("shares", []), net)
                periods, shares, net, exposure = filing_inputs(tree, filing, day, periods)
                assert shares is not None
                unused_share_sources.remove(cik)
                filing = filing | {"originalShareCountEvidence": entry}
        numeric_sic = int(catalog.get("sic") or 0)
        joined.append((base | {"filing": filing}, r, daily, periods, shares, net, exposure, numeric_sic, tree))
    if unused_share_sources:
        raise ValueError(f"No comparable original filing for share source issuers {sorted(unused_share_sources)}.")
    routed = EARLIER["route_companies"]([{"sic": r[7], "businessFacts": r[6]} for r in joined])
    qualified = []
    terms = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    for (base, original, daily, periods, shares, net, _, _, tree), route in zip(joined, routed, strict=True):
        reason = None
        if route["route"] != "operating":
            reason = "outside-operating-scope"
        elif not periods or not shares or net is None:
            reason = "comparable-filing-incomplete"
        elif net <= 0 or periods["current"]["operatingIncome"] <= 0:
            reason = "period-not-profitable"
        else:
            dividend = (dividends or {}).get((base["issuerId"], base["ticker"]))
            mark, reason = quote(base["ticker"], daily, day, periods["current"]["end"], original, fund_assets, dividend)
            if mark and mark["close"] * shares["current"] < rules["minApproxMarketCapUsd"]:
                reason = "below-large-cap-screen"
        if reason:
            withheld.append({**base, "reason": reason, "route": route})
            continue
        cik = base["issuerId"]
        signal = POWER["signals"](periods, terms)
        cap = mark["close"] * shares["current"]
        row = {**base, "priceEvidence": mark, "formationClose": mark["close"], "weight": cap, "route": route,
               "facts": periods, "shareEvidence": shares, "signals": signal, "netIncome": net}
        qualified.append(row)
        raw_facts[cik] = tree
        originals[cik] = row
    assert len(qualified) >= rules["minimumReferenceIssuers"]
    rows = INCUMBENT["forecast_formation"](day, qualified, READ(INCUMBENT["MODEL"]),
                                           READ(RESEARCH / "fair-value-priced-growth-score.json")["models"],
                                           READ(RESEARCH / "fair-value-operating-per-share-score.json")["assumptions"])
    cash = normalized_cash(day, rows, originals, raw_facts)
    book = ECONOMICS["forecast_formation"](day, rows, originals, cash, raw_facts, READ(ECONOMICS["REGISTER"]), verified_debt=True)
    summary = company_summary(book, raw_facts, day)
    return {"role": rules["role"], "formation": day, "registrationSha256": HASH(registration.read_bytes()),
            "issuerUniverse": len(positions), "fundAssetScaleFromCta": fund_assets, "qualified": len(qualified),
            "exclusions": dict(Counter(x["reason"] for x in withheld)), "screen": summary,
            "withheld": withheld, "book": book, "sources": hashes}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("source_packet", type=Path)
    cli.add_argument("class_ledger", type=Path)
    cli.add_argument("sponsor", type=Path)
    args = cli.parse_args()
    print(json.dumps(run(args.source_packet, args.class_ledger, args.sponsor), indent=2))
