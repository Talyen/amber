"""Replay the Fortune Brands spin-off and bound Kansas City Southern merger wealth."""

import argparse
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
import json
from math import inf, nextafter, prod
from pathlib import Path
import runpy
import subprocess

SPLIT = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-split-wealth.py"))
PILOT, SHARED, TRACK, REGULAR, DIVIDENDS = (
    SPLIT[k] for k in ("PILOT", "SHARED", "TRACK", "REGULAR", "DIVIDENDS")
)
checked, checksum, archive, read_archive, quoted, cash_actions, verify_terms, filing_text = (
    SPLIT[k] for k in ("checked", "checksum", "archive", "read_archive", "quoted",
                      "cash_actions", "verify_terms", "filing_text")
)
CONTINUING = DIVIDENDS["REPLAY"]
MARKET_BOUNDS = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-cash-bounds.py"))
CENT = Decimal(".01")
FOUR_PRICE_DECIMALS = Decimal(".00005")


def legacy_cash(raw, plan, original, ticker, spec, first, stop, market_source):
    alias = f"{ticker.lower()}-batch-digrin.htm"
    payments, closes, _ = REGULAR["source_tables"]({alias: raw[spec["legacyCash"]]}, ticker, {})
    rows = [row for row in original["dividends"] if row["act_symbol"] == ticker]
    amounts = {row["ex_date"]: Decimal(row["amount"]) for row in rows}
    original_prices = SHARED["quote_rows"](rows, "ex_date")
    if (len(amounts) != spec["legacyCashCount"] or len(rows) != len(amounts)
            or amounts != {day: amount for day, (amount, _) in payments.items() if first < day < stop}
            or any(closes.get(day) != original_prices.get((ticker, day)) for day in amounts)):
        raise ValueError(f"Incomplete original share-unit cash reconciliation for {ticker}")
    filings = cash_filings(raw, spec, payments, {}, amounts)
    sources = plan["sources"]
    price = {day: original_prices[(ticker, day)] for day in amounts}
    return cash_actions(spec["securityId"], amounts, price, lambda d: sources[filings[d]["file"]]["source"],
                        dict.fromkeys(amounts, market_source)), price, filings


def cash_filings(raw, spec, payments, cross, amounts):
    facts_file = spec["facts"]
    proofs = {day: {**period, "file": facts_file}
              for day, period in REGULAR["filed_cash"](raw[facts_file], spec, payments, cross).items()}
    for day, proof in spec.get("cashProofs", {}).items():
        if day not in amounts:
            continue
        verify_terms(raw, proof)
        if payments[day] != (Decimal(proof["amount"]), proof["paid"]):
            raise ValueError(f"Filed payment amount or date differs for {day}")
        proofs[day] = {"file": proof["file"]}
    if amounts.keys() - proofs.keys():
        raise ValueError(f"Missing filed cash support for {sorted(amounts.keys() - proofs.keys())}")
    return {day: proofs[day] for day in sorted(amounts)}


def checked_market(raw, plan, file):
    return SHARED["dolt_rows"](raw[file], plan["marketRevision"], plan["sources"][file]["source"])


def check_fill(evidence_row, original, ticker, first, entry, anchor):
    existing = SHARED["quote_rows"]([r for r in original["closes"] if r["act_symbol"] == ticker], "date")
    fill = evidence_row["fromExecution"]["entry"]
    if fill["session"] != entry or Decimal(str(fill["close"])) != existing[(ticker, entry)]:
        raise ValueError(f"Frozen entry differs for {ticker}")
    return fill, quoted(first, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), existing


def market_end(raw, plan, spec, quotes, terminal_prices, forecast, end):
    sid, ticker = spec["securityId"], spec["ticker"]
    isin = sid.removeprefix("ISIN:")
    if min(quotes) > forecast or max(quotes) != end:
        raise ValueError(f"Incomplete terminal market series for {ticker}")
    if file := spec.get("terminalNport"):
        mark = SHARED["terminal_nport"](raw[file], forecast, {isin})[isin]
    else:
        mark = CONTINUING["terminal_13f"](raw, isin[2:-1], spec["terminal13F"], forecast)
    if abs(quotes[forecast] - mark) > CENT:
        raise ValueError(f"Filed terminal mark differs for {ticker}")
    ends = {}
    for day in (forecast, end):
        if terminal_prices[(ticker, day)] != quotes[day]:
            raise ValueError(f"Independent terminal close differs for {ticker} on {day}")
        ends[day] = quoted(day, quotes[day], plan["sources"][spec["quotes"]]["source"])
    return ends


def reconcile_fortune(plan, raw, original, terminal, row, anchor, dates):
    spec = plan["positions"]["FBHS"]
    first, entry, forecast, end = dates
    distribution = spec["distribution"]
    day = distribution["session"]
    for proof in (distribution["parentFiling"], distribution["childFiling"]):
        verify_terms(raw, proof)
    parent_sid, child = spec["securityId"], distribution["child"]
    if (row["securityId"] != parent_sid or spec["parent"]["securityId"] != parent_sid
            or distribution["sharesPerParent"] != 1 or not first < day < forecast):
        raise ValueError("The Fortune Brands share distribution differs")
    fill, decision_price, old_marks = check_fill(row, original, "FBHS", first, entry, anchor)
    cash, ex_marks, old_proofs = legacy_cash(raw, plan, original, "FBHS", spec, first, day, plan["marketSource"])
    parent_vendor = TRACK["nasdaq_closes"](raw[spec["parent"]["quotes"]], "FBIN")
    overlaps = {d: q for d, q in ex_marks.items() if d in parent_vendor}
    overlaps.update({d: v for (_, d), v in old_marks.items() if d in parent_vendor and d < day})
    if len(overlaps) < 10:
        raise ValueError("Fortune Brands lacks independent pre-distribution price anchors")
    lower = max(close / (parent_vendor[d] + FOUR_PRICE_DECIMALS) for d, close in overlaps.items())
    upper = min(close / (parent_vendor[d] - FOUR_PRICE_DECIMALS) for d, close in overlaps.items())
    if lower > upper or not Decimal("1.20") < lower <= upper < Decimal("1.23"):
        raise ValueError("The archived Fortune Brands closes cannot be reconciled to the adjusted quote series")

    alias = {f"fbin-batch-{key}.htm": raw[spec[key]] for key in ("digrin", "crosscheck")}
    payments, _, cross = REGULAR["source_tables"](alias, "FBIN", {})
    issued_cash = {d: amount for d, (amount, _) in payments.items() if day < d <= end}
    split_rows = checked_market(raw, plan, spec["newCashArchive"])
    prices = SHARED["quote_rows"](split_rows, "ex_date")
    if ({(item["act_symbol"], item["ex_date"]): Decimal(item["amount"]) for item in split_rows}
            != {("FBIN", d): amount for d, amount in issued_cash.items()} or len(issued_cash) != spec["currentCashCount"]):
        raise ValueError("The post-distribution parent cash histories differ")
    for d in issued_cash:
        if cross[d][:2] != payments[d] or cross[d][3] != prices[("FBIN", d)] or cross[d][3] != parent_vendor[d]:
            raise ValueError(f"Continuing Fortune Brands dividend or ex-date close differs on {d}")
    new_proofs = cash_filings(raw, spec, payments, cross, issued_cash)
    file = spec["parent"]["quotes"]
    cash.extend(cash_actions(parent_sid, issued_cash, parent_vendor,
                             lambda d: plan["sources"][new_proofs[d]["file"]]["source"],
                             dict.fromkeys(issued_cash, plan["sources"][file]["source"])))
    verify_terms(raw, child["noCash"])
    verify_terms(raw, child["marketNoCash"])
    child_vendor = TRACK["nasdaq_closes"](raw[child["quotes"]], "MBC")
    if day not in child_vendor:
        raise ValueError("MasterBrand's first regular session must be present")
    parent_ends = market_end(raw, plan, spec["parent"], parent_vendor, terminal, forecast, end)
    child_ends = market_end(raw, plan, child, child_vendor, terminal, forecast, end)
    source = plan["sources"][distribution["parentFiling"]["file"]]["source"]
    actions = sorted(cash + [{"type": "distribution", "session": day, "securityId": parent_sid,
                              "childId": child["securityId"], "sharesPerParent": 1, "source": source}],
                     key=lambda event: event["session"])

    def path(start, stop):
        return {"status": "filled", "entry": start, "actions": actions,
                "endQuotes": {parent_sid: parent_ends[stop], child["securityId"]: child_ends[stop]}}

    row.update({"reason": None, "terminalClassCorroborated": True, "fromDecision": path(decision_price, forecast),
                "fromExecution": path(fill, end)})
    return {"securityId": parent_sid, "observed": True, "parentPriceBasis": {"lower": str(lower), "upper": str(upper)},
            "preDistributionCash": old_proofs, "postDistributionCash": new_proofs,
            "preDistributionClosesWithoutNasdaqCoverage": sorted(ex_marks.keys() - parent_vendor.keys()),
            "childSecurityId": child["securityId"], "sharesPerParent": 1, "firstRegularSession": day}


def cp_cash_intervals(plan, raw, spec, quotes, start, end):
    cp = spec["successor"]
    for proof in cp["distributionFilings"]:
        verify_terms(raw, proof)
    table = {f"cp-batch-{key}.htm": raw[cp[key]] for key in ("digrin", "crosscheck")}
    payments, marks, cross = REGULAR["source_tables"](table, "CP", {})
    archived_rows = [row for row in checked_market(raw, plan, cp["cashArchive"]) if start < row["ex_date"] <= end]
    archived_prices = SHARED["quote_rows"](archived_rows, "ex_date")
    archived = {r["ex_date"]: Decimal(r["amount"]) for r in archived_rows}
    dates = {d for d in payments if start < d <= end}
    moved = cp["disputedArchiveDates"]
    if len(dates) != cp["cashCount"] or dates - archived.keys() != set(moved) or archived.keys() - dates != set(moved.values()):
        raise ValueError("Canadian Pacific successor dividend dates differ")
    checks = {d: Decimal(info["cadAmount"]) for d, info in cp["dividendOverrides"].items()}
    fx_report = json.loads(raw[cp["fx"]])
    series = fx_report["seriesDetail"]["FXUSDCAD"]
    if series["label"] != "USD/CAD":
        raise ValueError("Wrong Bank of Canada FX direction")
    fx = {r["d"]: Decimal(r["FXUSDCAD"]["v"]) for r in fx_report["observations"] if "v" in r["FXUSDCAD"]}
    output = {}
    for d in sorted(dates):
        observed, paid = payments[d]
        traded = quotes[d]
        if d in checks and paid != cp["dividendOverrides"][d]["paid"]:
            raise ValueError(f"Filed Canadian Pacific payable date differs on {d}")
        cad = checks.get(d, Decimal(cp["cadStandardDividend"]))
        prior = moved.get(d, d)
        if archived_prices[("CP", prior)] != quotes[prior] or not (0 < archived[prior] <= cad):
            raise ValueError(f"Frozen Canadian Pacific cash or close differs on {prior}")
        if d in cross:
            secondary, pay_date, _, market_quote = cross[d]
            if pay_date != paid or market_quote != traded:
                raise ValueError(f"Canadian Pacific secondary close or payment date differs on {d}")
        else:
            secondary = observed
            if d not in moved and marks.get(d) != traded:
                raise ValueError(f"No independently linked Canadian Pacific ex-date close on {d}")

        # Bound the gross USD dividend amounts implied by the published CAD payment and available
        # daily conversion marks. Also retain the competing USD prints used for this sensitivity.
        converted = [cad / rate for day, rate in fx.items() if prior <= day <= paid]
        if len(converted) < 12 or not (min(converted) - Decimal(".001") < observed < max(converted) + Decimal(".001")
                                      and min(converted) - Decimal(".001") < secondary < max(converted) + Decimal(".001")):
            raise ValueError(f"Canadian Pacific USD dividend cannot be corroborated on {d}")
        usd_low, usd_high = min(*converted, observed, secondary), max(*converted, observed, secondary)
        if archived[prior] != cad and not usd_low - Decimal(".001") < archived[prior] < usd_high + Decimal(".001"):
            raise ValueError(f"Canadian Pacific archived payout currency cannot be resolved on {prior}")
        price_low, price_high = sorted((traded, quotes[prior]))
        output[d] = {"paid": paid, "cadAmount": str(cad), "usdLower": str(usd_low), "usdUpper": str(usd_high),
                     "closingPriceLower": str(price_low), "closingPriceUpper": str(price_high)}
    return output


def reconcile_kansas_city(plan, raw, original, terminal, row, anchor, dates, policy):
    spec = plan["positions"]["KSU"]
    cp = spec["successor"]
    first, entry, forecast, end = dates
    day, changed = spec["effectiveSession"], cp["idChangeSession"]
    for proof in (spec["completion"], spec["agreement"], spec["issuerTax"], cp["idChange"], spec["legacyTotal"]):
        verify_terms(raw, proof)
    sid, successor, final = spec["securityId"], cp["initialSecurityId"], cp["securityId"]
    if (row["securityId"] != sid or spec["cashUsdPerOldShare"] != "90" or spec["sharesPerOldShare"] != "2.884"
            or not entry < day < changed < forecast):
        raise ValueError("Kansas City Southern consideration differs")
    fill, decision_price, _ = check_fill(row, original, "KSU", first, entry, anchor)
    parent, _, proof = legacy_cash(raw, plan, original, "KSU", spec, first, day, plan["marketSource"])
    legacy_2021 = sum(Decimal(str(x["amount"])) for x in parent if x["session"].startswith("2021-"))
    if legacy_2021 != Decimal("1.62"):
        raise ValueError("Kansas City Southern 2021 payments do not add to the filed annual dividend")
    quotes = TRACK["nasdaq_closes"](raw[cp["quotes"]], "CP")
    if day not in quotes or changed not in quotes:
        raise ValueError("The Canadian Pacific corporate-action sessions must trade")
    ends = market_end(raw, plan, cp, quotes, terminal, forecast, end)
    distributions = cp_cash_intervals(plan, raw, spec, quotes, day, end)
    sources = plan["sources"]
    cash, ratio = (Decimal(spec[key]) for key in ("cashUsdPerOldShare", "sharesPerOldShare"))
    actions = [
        {"type": "exit", "session": day, "securityId": sid, "source": sources[spec["completion"]["file"]]["source"],
         "successor": {"securityId": successor, "sharesPerOld": float(ratio)}, "cash": {"dollarsPerOld": float(cash)}},
        {"type": "exit", "session": changed, "securityId": successor, "source": sources[cp["idChange"]["file"]]["source"],
         "successor": {"securityId": final, "sharesPerOld": 1}},
    ]
    actions = sorted(parent + actions, key=lambda action: action["session"])
    wealth = policy["wealth"]
    entry_factor = Decimal(1) + Decimal(wealth["entryBps"]) / 10000
    exit_factor = Decimal(1) - Decimal(wealth["exitBps"]) / 10000
    reinvestment = Decimal(1) + Decimal(wealth["reinvestmentBps"]) / 10000
    units = prod(1 + Decimal(str(payment["amount"])) / (
        Decimal(str(payment["reinvestAt"]["close"])) * reinvestment) for payment in parent) / (
        Decimal(str(fill["close"])) * entry_factor)
    stock = units * ratio * quotes[end] * exit_factor
    low_stock = stock * prod(1 + Decimal(r["usdLower"]) / (Decimal(r["closingPriceUpper"]) * reinvestment)
                             for r in distributions.values())
    high_stock = stock * prod(1 + Decimal(r["usdUpper"]) / (Decimal(r["closingPriceLower"]) * reinvestment)
                              for r in distributions.values())
    registered_benchmark = Decimal(str(row["benchmarkGrowthFromExecution"]))
    benchmark = MARKET_BOUNDS["benchmark"](plan["benchmark"], raw, original, entry, end, registered_benchmark)
    trading = sorted(d for d in benchmark if day < d <= end)
    cash_factor = max(Decimal(1), max(benchmark[end] / benchmark[d] * exit_factor / reinvestment for d in trading))
    bounds = {"lowerNetGrowth": nextafter(float(low_stock), -inf),
              "upperNetGrowth": nextafter(float(high_stock + units * cash * cash_factor), inf),
              "source": sources[spec["agreement"]["file"]]["source"]}

    def path(start, stop):
        return {"status": "filled", "entry": start, "actions": actions, "endQuotes": {final: ends[stop]}}

    row.update({"reason": "mixed-merger-cash-receipt-date-unresolved", "terminalClassCorroborated": True,
                "fromDecision": path(decision_price, forecast), "fromExecution": path(fill, end),
                "documentedBounds": bounds})
    return {"securityId": sid, "observed": False, "effectiveSession": day, "initialSuccessorSecurityId": successor,
            "terminalSecurityId": final, "successorIdChangeSession": changed,
            "stockComponentLower": str(low_stock),
            "stockComponentUpper": str(high_stock), "cashComponentUpper": str(units * cash * cash_factor),
            "firstPossibleReinvestmentSession": trading[0], "lastPossibleReinvestmentSession": trading[-1],
            "preMergerCash": proof, "successorDividendSensitivity": distributions, "documentedNetGrowthBounds": bounds}


def add_paths(plan, raw, original, evidence, anchors, dates, policy):
    flags = checked_market(raw, plan, "sector-split-check.json")
    if flags:
        raise ValueError("An unreviewed stock split affects the remaining corporate actions")
    terminal = SHARED["quote_rows"](checked_market(raw, plan, "spinoff-market-closes.json"), "date")
    rows = {row["securityId"]: row for row in evidence["rows"]}
    result = {}
    for ticker, reconcile in (("FBHS", reconcile_fortune), ("KSU", reconcile_kansas_city)):
        spec = plan["positions"][ticker]
        sid = spec["securityId"]
        row, anchor = rows[sid], anchors[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"], row["terminalClassCorroborated"]) != (
                ticker, spec["issuerId"], "corporate-action-chain-unreviewed", False):
            raise ValueError(f"Unexpected frozen identity for {ticker}")
        extra = (policy,) if ticker == "KSU" else ()
        result[ticker] = reconcile(plan, raw, original, terminal, row, anchor, dates, *extra)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "shared-corporate-actions-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "continuing-cash-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Shared corporate action supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    market_revision = policy["decisionQuote"]["revision"]
    anchors = {r["securityId"]: r for r in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "splits", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), market_revision))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    plan.update({"marketRevision": market_revision, "marketSource": evidence["marketSource"]})
    positions = add_paths(plan, raw, original, evidence, anchors, dates, policy)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["sharedCorporateActionsSupplement"] = provenance
    encoded = (json.dumps(evidence, separators=(",", ":")) + "\n").encode()
    with args.evidence.open("xb") as output:
        output.write(encoded)
    script = """
      import { scoreFrozenPilot } from "./scripts/valuation-research-outcomes.ts";
      const [pilot, evidence] = process.argv.slice(1);
      process.stdout.write(JSON.stringify(scoreFrozenPilot(pilot + "/decision-v2",
        pilot + "/registration.json", pilot + "/policy.json", evidence)));
    """
    score = subprocess.check_output(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
                                     "--input-type=module", "-e", script, str(PILOT), str(args.evidence)])
    report, previous = json.loads(score), read_archive(prior["archives"]["score"])
    before = {r["securityId"]: r for r in previous["rows"]}
    after = {r["securityId"]: r for r in report["rows"]}
    if after.keys() != before.keys() or {sid for sid in after if after[sid] != before[sid]} != {r["securityId"] for r in positions.values()}:
        raise ValueError("The supplement changed another holding")
    if any(s != previous["strategies"][name] for name, s in report["strategies"].items() if name != "eligible-equal-weight"):
        raise ValueError("The original ranked strategies were revised")
    for position in positions.values():
        row = after[position["securityId"]]
        status = "observed" if position["observed"] else "unresolved"
        if any(row[key]["status"] != status for key in ("fromExecution", "fromDecision")):
            raise ValueError(f"Unexpected wealth status for {position['securityId']}")
        if position["observed"]:
            position["executionNetGrowth"] = row["fromExecution"]["net"]
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"],
               "materialMarginPctPoints": policy["wealth"]["materialDifferenceAnnualizedPctPoints"],
               "supplement": provenance, "coverage": report["coverage"], "positions": positions, "sourceObjects": refs,
               "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
