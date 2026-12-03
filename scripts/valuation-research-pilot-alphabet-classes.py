"""Replay both Alphabet share classes in the frozen June 2020 pilot."""

import argparse
from datetime import date
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess


BASE = runpy.run_path(str(Path(__file__).with_name("valuation-research-pilot-final-control-wealth.py")))
PILOT, SHARED, TRACK, DIVIDENDS, ORDINARY = (BASE[name] for name in ("PILOT", "SHARED", "TRACK", "DIVIDENDS", "ORDINARY"))
archive, checked, checksum, quoted, read_archive, verify_terms = (
    BASE[name] for name in ("archive", "checked", "checksum", "quoted", "read_archive", "verify_terms"))
CENT = Decimal("0.01")


def filed_date(day):
    value = date.fromisoformat(day)
    return f"{value:%B} {value.day}, {value.year}"


def nasdaq_payments(body, first, end):
    report = json.loads(body)
    if report["status"]["rCode"] != 200:
        raise ValueError("Alphabet's Nasdaq distribution calendar is unavailable")
    payments = {}
    for row in report["data"]["dividends"]["rows"]:
        day = TRACK["session"](row["exOrEffDate"])
        if first < day <= end:
            record = TRACK["session"](row["recordDate"])
            paid = TRACK["session"](row["paymentDate"])
            if row["type"] != "Cash" or row["currency"] != "USD" or day in payments or not day == record <= paid:
                raise ValueError("Unreconciled date, currency, or type in the Nasdaq dividend calendar")
            payments[day] = TRACK["usd"](row["amount"]), paid
    return payments


def yahoo_prices(body, ticker):
    chart = json.loads(body, parse_float=Decimal)["chart"]
    series, = chart["result"]
    meta = series["meta"]
    if chart["error"] or (meta["symbol"], meta["currency"], meta["exchangeName"], meta["dataGranularity"]) != (
            ticker, "USD", "NMS", "1d"):
        raise ValueError("The independent quote archive has a different instrument or currency")
    quotes, = series["indicators"]["quote"]
    sessions = list(map(DIVIDENDS["study_date"], series["timestamp"]))
    if not len(set(sessions)) == len(sessions) == len(quotes["close"]) == len(quotes["volume"]):
        raise ValueError("The independent Alphabet price series has duplicate or unaligned rows")
    prices = {day: close for day, close, volume in zip(sessions, quotes["close"], quotes["volume"])
              if close is not None and close > 0 and volume is not None and volume > 0}
    return prices, series["events"]


def reconcile_sources(raw, plan, decision, entry, forecast, end):
    identity = plan["identity"]
    split = plan["split"]
    verify_terms(raw, {"file": identity["file"], "patterns": [
        r"Class A Common Stock, \$0\.001 par value GOOGL Nasdaq Stock Market LLC",
        r"Class C Capital Stock, \$0\.001 par value GOOG Nasdaq Stock Market LLC"]})
    verify_terms(raw, {"file": split["file"], "patterns": [
        r"20-for-one stock split of Alphabet[’']s Class A common stock, Class B common stock, and Class C capital stock",
        r"19 additional shares for every one share",
        r"Trading is expected to begin on a split-adjusted basis on July 18, 2022"]})
    verify_terms(raw, {"file": "2024-12-31.htm", "patterns": [r"total cash dividends, which were first paid in June 2024"]})
    payouts = {}
    for payment in plan["cashPayments"]:
        day, paid, amount = (payment[field] for field in ("session", "paid", "amount"))
        day_text, paid_text = filed_date(day), filed_date(paid)
        verify_terms(raw, {"file": payment["file"], "patterns": [
            r"cash dividend of \$" + re.escape(amount) + r".{0,230}"
            + r"(?:paid|payable) on " + paid_text + r".{0,90}stockholders of record.{0,125}"
            + day_text,
            r"Class A, Class B, and Class C shares"]})
        if day in payouts or not split["session"] < day <= forecast <= end:
            raise ValueError("Invalid Alphabet cash payment after the split")
        payouts[day] = Decimal(amount), paid

    ids = {item["securityId"].removeprefix("ISIN:") for item in plan["classes"].values()}
    first_marks = SHARED["terminal_nport"](raw["start-spy.xml"], decision, ids)
    forecast_marks = SHARED["terminal_nport"](raw["end-spy.xml"], forecast, ids)
    marked = SHARED["quote_rows"](SHARED["dolt_rows"](
        raw["archive-closes.json"], plan["archiveRevision"], plan["sources"]["archive-closes.json"]["source"]), "date")
    split_rows = SHARED["dolt_rows"](raw["archive-splits.json"], plan["archiveRevision"],
                                   plan["sources"]["archive-splits.json"]["source"])
    for ticker, info in plan["classes"].items():
        prefix = ticker.lower()
        sid = info["securityId"]
        isin = sid.removeprefix("ISIN:")
        traded = {day: price for (symbol, day), price in marked.items() if symbol == ticker}
        source = plan["sources"][prefix + "-nasdaq.json"]["source"]
        independent = plan["sources"]["archive-closes.json"]["source"]
        exchange = TRACK["nasdaq_closes"](raw[prefix + "-nasdaq.json"], ticker)
        secondary, events = yahoo_prices(raw[prefix + "-yahoo.json"], ticker)
        phases = {(row["ex_date"], Decimal(row["to_factor"]) / Decimal(row["for_factor"])) for row in split_rows
                  if row["act_symbol"] == ticker}
        if phases != {(split[key], split["factor"]) for key in ("session", "unsupportedArchiveDate")}:
            raise ValueError("Alphabet's archived split flags differ from the signed source review")
        observed_split, = events["splits"].values()
        if (DIVIDENDS["study_date"](observed_split["date"]), observed_split["numerator"], observed_split["denominator"]) != (
                split["session"], split["factor"], 1):
            raise ValueError("The actual split date or scale differs from the secondary archive")
        observed_cash = {DIVIDENDS["study_date"](row["date"]): row["amount"] for row in events["dividends"].values()}
        if (nasdaq_payments(raw[prefix + "-dividends.json"], decision, end) != payouts
                or observed_cash != {day: amount for day, (amount, _) in payouts.items()}):
            raise ValueError("Alphabet's cash distribution series disagree")
        if (not {decision, entry, forecast, end, split["session"], split["unsupportedArchiveDate"], *payouts} <= traded.keys()
                or first_marks[isin] != traded[decision] or forecast_marks[isin] != traded[forecast]):
            raise ValueError("A required price fails the filed share-class marks")
        for day, price in traded.items():
            scale = split["factor"] if day < split["session"] else 1
            if (secondary[day] * scale).quantize(CENT) != price or (
                    day not in (decision, entry) and (exchange[day] * scale).quantize(CENT) != price):
                raise ValueError(f"Nominal prices disagree for {ticker} on {day}")
        actions = [{"type": "split", "session": split["session"], "securityId": sid, "newPerOld": split["factor"],
                    "source": plan["sources"][split["file"]]["source"]}]
        declarations = {payment["session"]: plan["sources"][payment["file"]]["source"] for payment in plan["cashPayments"]}
        actions.extend(ORDINARY["cash_actions"](sid, {day: amount for day, (amount, _) in payouts.items()}, traded,
                                               declarations.__getitem__, dict.fromkeys(payouts, source)))
        paths = [{"status": "filled", "entry": quoted(start, traded[start], independent), "actions": actions,
                  "endQuotes": {sid: quoted(stop, traded[stop], source)}}
                 for start, stop in ((decision, forecast), (entry, end))]
        yield ticker, sid, paths, {"class": info["class"], "securityId": sid,
                                  "nominalCloses": {day: str(traded[day].quantize(CENT)) for day in (decision, entry, forecast, end)},
                                  "cashReinvestments": {day: str(traded[day].quantize(CENT)) for day in payouts},
                                  "unsupportedArchiveSplitDate": split["unsupportedArchiveDate"],
                                  "effectiveSplitSession": split["session"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "alphabet-classes-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "abiomed-timing-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    faces = {row["securityId"]: row for row in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    evidence = read_archive(prior["archives"]["evidence"])
    previous = read_archive(prior["archives"]["score"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("The Alphabet review belongs to a different decision roster")
    decision, entry, forecast, end = (freeze[name][:10] for name in
                                      ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    if (checksum(raw["start-spy.xml"]) != freeze["fund"]["holdingsSha256"]
            or checksum(raw["end-spy.xml"]) != evidence["terminalHoldingsSha256"]):
        raise ValueError("Alphabet's original holdings have been replaced")
    rows = {row["securityId"]: row for row in evidence["rows"]}
    benchmark = {row["session"]: row["close"] for row in evidence["cashReinvestmentBenchmark"]["levels"]}
    growth = previous["strategies"]["eligible-equal-weight"]["benchmarkGrowth"]
    if abs(benchmark[end] / benchmark[entry] - growth) > 1e-12:
        raise ValueError("The matched closing benchmark differs from the frozen score")
    positions = {}
    for ticker, sid, paths, proof in reconcile_sources(raw, plan, decision, entry, forecast, end):
        face = faces[sid]
        if (face["issuerId"], face["latestFilingAccession"], face["reason"], face["forecast"]) != (
                plan["identity"]["cik"], plan["identity"]["accession"], "unreconciled-share-class", None):
            raise ValueError("The outcome cannot revise the frozen Alphabet forecast status")
        old_entry = rows[sid].get("fromExecution", {}).get("entry")
        if ticker == "GOOGL":
            if (face["ticker"] != ticker or face["decisionPrice"] != paths[0]["entry"]["close"] or old_entry is None
                    or old_entry["close"] != paths[1]["entry"]["close"]
                    or abs(rows[sid]["benchmarkGrowthFromExecution"] - growth) > 1e-12
                    or rows[sid]["reason"] != "corporate-action-chain-unreviewed"):
                raise ValueError("Previously observed Class A inputs changed")
        elif (face["ticker"] is not None or face["decisionPrice"] is not None or old_entry is not None
              or rows[sid]["reason"] != "unreconciled-decision-security"):
            raise ValueError("Unexpected existing Class C decision or fill")
        rows[sid].update(ticker=ticker, reason=None, fromDecision=paths[0], fromExecution=paths[1],
                         benchmarkGrowthFromExecution=rows[sid].get("benchmarkGrowthFromExecution", growth),
                         terminalClassCorroborated=True)
        positions[ticker] = {**proof, "frozenForecastWithholding": face["reason"]}

    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["alphabetClassOutcomeSupplement"] = provenance
    encoded = (json.dumps(evidence, separators=(",", ":")) + "\n").encode()
    with args.evidence.open("xb") as output:
        output.write(encoded)
    script = """
      import { scoreFrozenPilot } from "./scripts/valuation-research-outcomes.ts";
      const [pilot, evidence] = process.argv.slice(1);
      process.stdout.write(JSON.stringify(scoreFrozenPilot(pilot + "/decision-v2",
        pilot + "/registration.json", pilot + "/policy.json", evidence)));
    """
    score = subprocess.check_output(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
                                     "--experimental-strip-types", "--input-type=module", "-e", script,
                                     str(PILOT), str(args.evidence)])
    report = json.loads(score)
    if any(previous[field] != report[field] for field in ("strategies", "forecastAccuracy")):
        raise ValueError("New Alphabet outcomes must reproduce the frozen strategy and forecast scores")
    changed = {item["securityId"] for item in positions.values()}
    if {new["securityId"] for old, new in zip(previous["rows"], report["rows"]) if old != new} != changed:
        raise ValueError("An unrelated outcome changed during the Alphabet review")
    scored = {row["securityId"]: row for row in report["rows"] if row["securityId"] in changed}
    for item in positions.values():
        result = scored[item["securityId"]]
        if any(result[key]["status"] != "observed" for key in ("fromDecision", "fromExecution")):
            raise ValueError("An Alphabet share class has no scored historical wealth")
        item.update(decisionGrossGrowth=result["fromDecision"]["gross"], executionNetGrowth=result["fromExecution"]["net"])
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"],
               "supplement": provenance, "coverage": report["coverage"], "positions": positions,
               "sourceObjects": refs, "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")
    print(json.dumps(receipt["coverage"], indent=2))


if __name__ == "__main__":
    main()
