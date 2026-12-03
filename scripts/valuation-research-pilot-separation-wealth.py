"""Replay the three highest-weight unresolved parent stocks and their four separations."""

import argparse
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import re
import runpy
import subprocess

BASE = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-regular-distributions.py"))
PILOT, SHARED, TRACK, DIVIDENDS = (BASE[k] for k in ("PILOT", "SHARED", "TRACK", "DIVIDENDS"))
checked, checksum, archive, read_archive, quoted = (BASE[k] for k in ("checked", "checksum", "archive", "read_archive", "quoted"))
cash_actions = BASE["BASE"]["cash_actions"]
CENT = Decimal(".01")
QUOTE_ROUNDING = Decimal(".00005")


def payout_table(raw):
    result = {}
    for row in TRACK["REPLAY"]["table"](raw):
        if len(row) != 5 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", row[0]) or not "2019-01-01" <= row[0] <= "2026-07-01":
            continue
        day, paid, amount, _, close = row
        if day in result or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", paid) or paid < day:
            raise ValueError(f"Unreconciled payout date {day}")
        result[day] = (Decimal(amount.split()[0]), paid, Decimal(close.split()[0]) if close.endswith(" USD") else None)
    return result


def amount_support(raw, spec, table, absolute, study):
    amounts = {day: (absolute.get(day, amount), paid) for day, (amount, paid, _) in table.items()}
    matches = BASE["filed_cash"](raw[spec["facts"]], spec, amounts, {})
    for day, proof in spec.get("cashDeclarations", {}).items():
        DIVIDENDS["confirm_filing"](raw, proof)
        if absolute[day] != Decimal(proof["amount"]):
            raise ValueError(f"Declared nominal amount has changed on {day}")
    missing = study.keys() - (matches.keys() | spec.get("cashDeclarations", {}).keys())
    if missing:
        raise ValueError(f"No original filing corroborates the amounts on {sorted(missing)}")


def normalization(ticker, vendor, original, before):
    anchors = {day: close for day, close in original.items() if day < before and day in vendor}
    if len(anchors) < 5:
        raise ValueError(f"Too few independent quotes to identify the historical share basis for {ticker}")
    lower = max(close / (vendor[day] + QUOTE_ROUNDING) for day, close in anchors.items())
    upper = min(close / (vendor[day] - QUOTE_ROUNDING) for day, close in anchors.items())
    if not lower <= upper or any(vendor.get(day) != price for day, price in original.items() if day >= before):
        raise ValueError(f"The exchange share basis cannot be reconciled for {ticker}")
    return {"lower": str(lower), "upper": str(upper), "sessions": len(anchors)}


def parent_actions(plan, raw, ticker, spec, sid, original, vendor, first, end):
    archive_cash = {row["ex_date"]: Decimal(row["amount"]) for row in original["dividends"] if row["act_symbol"] == ticker}
    closes = {day: price for (symbol, day), price in SHARED["quote_rows"](original["closes"], "date").items() if symbol == ticker}
    ex_prices = {day: price for (symbol, day), price in SHARED["quote_rows"](original["dividends"], "ex_date").items() if symbol == ticker}
    table = payout_table(raw[spec["payoutTable"]])
    market_days = {day for day in table if first < day <= end}
    if len(market_days) != spec["dividendCount"] or market_days != archive_cash.keys():
        raise ValueError(f"Dividend dates disagree for {ticker}")
    # Preserve original share-unit amounts even when the data vendor restates them after a separation.
    nominal = dict(archive_cash)
    if rate := spec.get("earlierQuarterlyRate"):
        nominal.update({day: Decimal(rate["amount"]) for day in table if day < rate["until"] and day not in nominal})
    amount_support(raw, spec, table, nominal, archive_cash)
    basis = normalization(ticker, vendor, {**closes, **ex_prices}, spec["adjustmentEnds"])
    exchange_source = plan["sources"][spec["quotes"]]["source"]
    price_sources = dict.fromkeys(ex_prices, plan["originalMarketSource"])
    replacements = {}
    for day in sorted(archive_cash.keys() - ex_prices.keys()):
        market = vendor[day]
        if day < spec["adjustmentEnds"]:
            lower = (Decimal(basis["lower"]) * (market - QUOTE_ROUNDING)).quantize(CENT, rounding=ROUND_HALF_UP)
            upper = (Decimal(basis["upper"]) * (market + QUOTE_ROUNDING)).quantize(CENT, rounding=ROUND_HALF_UP)
            if lower != upper:
                raise ValueError(f"The adjusted exchange close cannot identify one original cent for {ticker} {day}")
            market = lower
        if market != table[day][2] or day not in spec["expectedRecoveredCloses"] or market != Decimal(spec["expectedRecoveredCloses"][day]):
            raise ValueError(f"Independent published close differs for {ticker} {day}")
        ex_prices[day] = market
        replacements[day] = str(market)
        price_sources[day] = exchange_source if day >= spec["adjustmentEnds"] else plan["sources"][spec["payoutTable"]]["source"]
    if replacements.keys() != spec["expectedRecoveredCloses"].keys():
        raise ValueError(f"Unexpected recovered ex-dates for {ticker}")
    proof_sources = {day: plan["sources"][proof["file"]]["source"] for day, proof in spec.get("cashDeclarations", {}).items()}
    actions = cash_actions(sid, archive_cash, ex_prices,
                           lambda day: proof_sources.get(day, plan["sources"][spec["facts"]]["source"]), price_sources)
    return actions, closes, basis, replacements


def child_path(plan, raw, spec, session, forecast, end):
    sid, ticker = spec["securityId"], spec["ticker"]
    file = spec["quotes"]
    if spec.get("doltCloses"):
        rows = SHARED["dolt_rows"](raw[file], plan["marketRevision"], plan["sources"][file]["source"])
        price = {day: close for (symbol, day), close in SHARED["quote_rows"](rows, "date").items() if symbol == ticker}
        if price.keys() != {forecast, end}:
            raise ValueError("Unverified sessions for the delisted successor")
    else:
        price = TRACK["nasdaq_closes"](raw[file], ticker)
        if max(price) != end:
            raise ValueError(f"Successor prices do not cover both horizons for {ticker}")
    identity = spec["terminal13F"]
    mark = DIVIDENDS["REPLAY"]["terminal_13f"](raw, sid.removeprefix("ISIN:")[2:-1], identity, forecast)
    if abs(price[forecast] - mark) > CENT:
        raise ValueError(f"Filed terminal share class differs for {ticker}")
    source = plan["sources"][file]["source"]
    dividends = []
    if "noCash" in spec:
        for proof in spec["noCash"]:
            DIVIDENDS["confirm_filing"](raw, proof)
    else:
        table = payout_table(raw[spec["payoutTable"]])
        cash = {day: value for day, (value, _, _) in table.items() if session < day <= end}
        if len(cash) != spec["dividendCount"]:
            raise ValueError(f"Dividend count differs for {ticker}")
        amount_support(raw, spec, table, cash, cash)
        file = spec["cashArchive"]
        archive_rows = SHARED["dolt_rows"](raw[file], plan["marketRevision"], plan["sources"][file]["source"])
        archived = {row["ex_date"]: Decimal(row["amount"]) for row in archive_rows if row["act_symbol"] == ticker}
        archive_closes = SHARED["quote_rows"](archive_rows, "ex_date")
        if cash.keys() - archived.keys() != set(spec["missingArchiveDates"]) or any(cash.get(day) != amount for day, amount in archived.items()):
            raise ValueError(f"Unexpected market cash coverage for {ticker}")
        for day in cash:
            comparator = archive_closes.get((ticker, day), table[day][2])
            if price[day] != comparator:
                raise ValueError(f"Independent successor ex-date price differs on {day}")
        proof_sources = {day: plan["sources"][proof["file"]]["source"] for day, proof in spec.get("cashDeclarations", {}).items()}
        dividends = cash_actions(sid, cash, price,
                                 lambda day: proof_sources.get(day, plan["sources"][spec["facts"]]["source"]), dict.fromkeys(cash, source))
    return dividends, {day: quoted(day, price[day], source) for day in (forecast, end)}


def add_paths(plan, raw, original, nport, evidence, anchors, dates):
    first, entry, forecast, end = dates
    rows = {row["securityId"]: row for row in evidence["rows"]}
    positions = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        anchor, row = anchors[sid], rows[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Frozen identity differs for {ticker}")
        if not row["terminalClassCorroborated"] or any(r["act_symbol"] == ticker for r in original["splits"]):
            raise ValueError(f"An unverified change affects the parent stock for {ticker}")
        vendor = TRACK["nasdaq_closes"](raw[spec["quotes"]], ticker)
        if (min(vendor), max(vendor), len(vendor)) != ("2020-11-27", end, 1152):
            raise ValueError(f"Incomplete parent price coverage for {ticker}")
        actions, prices, basis, repairs = parent_actions(plan, raw, ticker, spec, sid, original, vendor, first, end)
        isin = sid.removeprefix("ISIN:")
        mark = SHARED["terminal_nport"](nport, forecast, {isin})[isin]
        fill = row["fromExecution"]["entry"]
        if abs(prices[forecast] - mark) > CENT or fill["session"] != entry or Decimal(str(fill["close"])) != prices[entry]:
            raise ValueError(f"The filed terminal class or frozen execution price disagrees for {ticker}")
        ends = {day: {sid: quoted(day, prices[day], plan["originalMarketSource"])} for day in (forecast, end)}
        issuances = {}
        for distribution in spec["distributions"]:
            for pattern in distribution["filingPatterns"]:
                DIVIDENDS["confirm_filing"](raw, {"file": distribution["filing"], "pattern": pattern})
            day, child = distribution["firstRegularSession"], distribution["child"]
            child_id = child["securityId"]
            ratio = distribution["numerator"] / distribution["denominator"]
            income, marks = child_path(plan, raw, child, day, forecast, end)
            actions.append({"type": "distribution", "securityId": sid, "session": day, "childId": child_id,
                            "sharesPerParent": ratio, "source": plan["sources"][distribution["filing"]]["source"]})
            actions.extend(income)
            for when, trade in marks.items():
                ends[when][child_id] = trade
            issuances[child["ticker"]] = {"session": day, "sharesPerParent": ratio, "dividends": len(income),
                                           "forecastExitClose": marks[forecast]["close"], "portfolioExitClose": marks[end]["close"]}
        actions.sort(key=lambda item: item["session"])
        if len({(item["securityId"], item["session"]) for item in actions}) != len(actions):
            raise ValueError(f"Same-session parent or successor actions require ordered treatment for {ticker}")

        def path(start, stop):
            return {"status": "filled", "entry": start, "actions": actions, "endQuotes": ends[stop]}

        row.update({"reason": None, "fromDecision": path(quoted(first, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), forecast),
                    "fromExecution": path(fill, end)})
        positions[ticker] = {"securityId": sid, "parentDividends": spec["dividendCount"], "parentCloseNormalization": basis,
                             "recoveredExDateCloses": repairs, "distributedShares": issuances}
    return positions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "separation-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "regular-distributions-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Separation supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    plan.update({"marketRevision": policy["decisionQuote"]["revision"], "originalMarketSource": evidence["marketSource"]})
    anchors = {r["securityId"]: r for r in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "splits", "dividends"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), plan["marketRevision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    xml, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(xml, evidence["terminalHoldingsSha256"])
    positions = add_paths(plan, raw, original, fund, evidence, anchors, dates)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["separationWealthSupplement"] = provenance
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
        if any(row[k]["status"] != "observed" for k in ("fromExecution", "fromDecision")):
            raise ValueError("Expected observed wealth at both horizons")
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
