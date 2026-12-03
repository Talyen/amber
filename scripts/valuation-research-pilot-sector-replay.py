"""Replay the holdings with unresolved differential weight in the sector portfolios."""

import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy
import subprocess

BASE = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-matched-operating.py"))
PILOT, REPLAY, SHARED, TRACK, DIVIDENDS = (BASE[k] for k in ("PILOT", "REPLAY", "SHARED", "TRACK", "DIVIDENDS"))
checked, checksum, archive, read_archive, quoted = (BASE[k] for k in ("checked", "checksum", "archive", "read_archive", "quoted"))


def verify(raw, filing):
    DIVIDENDS["confirm_filing"](raw, filing)


def issuer_cash(ticker, spec, raw, original, nasdaq, sources, market_source, first, last):
    key = ticker.lower()
    table = TRACK["REPLAY"]["table"]
    secondary_cash, secondary_prices = {}, {}
    for row in table(raw[f"{key}-digrin.htm"]):
        if len(row) != 5 or not "2019-01-01" <= row[0] <= "2026-07-01" or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", row[0]):
            continue
        day, _, value, _, price = row
        if day in secondary_cash or " USD" not in value:
            raise ValueError(f"Unrecognized secondary cash row for {ticker}")
        secondary_cash[day] = Decimal(value.split()[0])
        secondary_prices[day] = Decimal(price.split()[0]) if price.endswith(" USD") else None
    for day, adjustment in spec.get("dateCorrections", {}).items():
        verify(raw, adjustment)
        corrected = adjustment["date"]
        if corrected in secondary_cash or corrected not in nasdaq or (day not in nasdaq and not adjustment.get("marketClosed")):
            raise ValueError(f"Invalid ex-date correction for {ticker} on {day}")
        secondary_cash[corrected] = secondary_cash.pop(day)
        secondary_prices.pop(day)

    cash = {day: amount for day, amount in secondary_cash.items() if first < day <= last}
    archived = {r["ex_date"]: Decimal(r["amount"]) for r in original["dividends"] if r["act_symbol"] == ticker}
    listed = {r[0]: TRACK["usd"](r[1]) for r in table(raw[f"{key}-cash.htm"]) if len(r) == 5 and r[1].startswith("$")
              and first < r[0] <= last and re.fullmatch(r"\d{4}-\d{2}-\d{2}", r[0])}
    for day, adjustment in spec.get("dateCorrections", {}).items():
        if day in listed:
            value = listed.pop(day)
            if listed.setdefault(adjustment["date"], value) != value:
                raise ValueError(f"Revised market ex-date disagrees on payment amount for {ticker}")
    if (len(cash) != spec["dividendCount"] or archived.keys() - cash.keys() or listed.keys() - cash.keys() or
            cash.keys() - archived.keys() != spec["addedDividends"].keys() or
            any(abs(amount - cash[day]) > Decimal(".0005") for table_cash in (archived, listed)
                for day, amount in table_cash.items())):
        raise ValueError(f"{ticker} market dividend inventories need review")
    periods = DIVIDENDS["issuer_periods"](raw[f"{key}-facts.json"], spec["issuerId"], secondary_cash, "2019-01-01", "2026-07-01")
    for day, proof in spec.get("declarations", {}).items():
        verify(raw, proof)
        if cash[day] != Decimal(proof["amount"]):
            raise ValueError(f"Cash amount does not agree with declaration for {ticker} {day}")
    if cash.keys() - (periods.keys() | spec.get("declarations", {}).keys()):
        raise ValueError(f"Missing filing corroboration for {ticker}: {sorted(cash.keys() - periods.keys())}")

    archive_ex = SHARED["quote_rows"](original["dividends"], "ex_date")
    prices, origins = {}, {}
    for day, amount in sorted(cash.items()):
        archived_close = archive_ex.get((ticker, day))
        exchange = nasdaq.get(day)
        if archived_close is not None:
            if archived_close != (exchange if exchange is not None else secondary_prices.get(day)):
                raise ValueError(f"Conflicting original ex-date close for {ticker} {day}")
            value, source = archived_close, market_source
        else:
            if exchange is None:
                raise ValueError(f"Missing Nasdaq reinvestment close for {ticker} {day}")
            check = spec["addedDividends"].get(day)
            if check and "pricePattern" in check:
                verify(raw, {"file": check["priceFile"], "pattern": check["pricePattern"]})
                alternative = Decimal(check["close"])
            elif check:
                display = datetime.fromisoformat(day).strftime("%b %-d, %Y")
                match, = [r for r in table(raw[check["priceFile"]]) if len(r) == 5 and r[0] == display]
                if (TRACK["usd"](match[1].replace(" ", "")) != amount or
                        datetime.strptime(match[3], "%b %d, %Y").date().isoformat() != check["payment"]):
                    raise ValueError(f"Dividend and independent close do not refer to the same event for {ticker}")
                alternative = TRACK["usd"](match[4].replace(" ", ""))
            else:
                alternative = secondary_prices.get(day)
            if exchange != alternative:
                raise ValueError(f"Recovered close lacks corroboration for {ticker} {day}")
            value, source = exchange, sources[f"{key}-nasdaq.json"]["source"]
        prices[day], origins[day] = value, source
    facts = sources[f"{key}-facts.json"]["source"]
    cash_sources = {day: sources[proof["file"]]["source"] for day, proof in spec.get("declarations", {}).items()}
    return REPLAY["cash_actions"](spec["securityId"], cash, prices, lambda day: cash_sources.get(day, facts), origins)


def reconcile(plan, raw, original, evidence, anchors, market, dates):
    first, entry, forecast, exit_day = dates
    rows = {row["securityId"]: row for row in evidence["rows"]}
    closes = SHARED["quote_rows"](original["closes"], "date")
    xml, = market.glob(f"{forecast}-spy-*.xml")
    holdings = checked(xml, evidence["terminalHoldingsSha256"])
    positions = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        anchor, row = anchors[sid], rows[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (
                ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Frozen security differs for {ticker}")
        if any(r["act_symbol"] in (ticker, spec.get("terminalTicker", ticker)) for r in original["splits"]):
            raise ValueError(f"Unreviewed split for {ticker}")
        key = ticker.lower()
        nasdaq = TRACK["nasdaq_closes"](raw[f"{key}-nasdaq.json"], ticker)
        if (min(nasdaq), max(nasdaq), len(nasdaq)) != (plan["firstNasdaqSession"], exit_day, plan["nasdaqSessions"]):
            raise ValueError(f"Incomplete exchange coverage for {ticker}")
        mark = SHARED["terminal_nport"](holdings, forecast, {sid.removeprefix("ISIN:")})[sid.removeprefix("ISIN:")]
        source = plan["sources"][f"{key}-nasdaq.json"]["source"]
        fill = row["fromExecution"]["entry"]
        if fill["session"] != entry or Decimal(str(fill["close"])) != closes[(ticker, entry)]:
            raise ValueError(f"Original entry no longer matches {ticker}")

        if "terminalTicker" in spec:
            for proof in spec["filings"]:
                verify(raw, proof)
            alternative = REPLAY["archived_closes"](raw["fi-cx.htm"])
            if (mark != nasdaq[forecast] or alternative[exit_day] != nasdaq[exit_day]
                    or alternative[forecast] != Decimal(spec["rejectedTerminalClose"])):
                raise ValueError("The Fiserv terminal marks did not reconcile")
            if any(r["act_symbol"] in (ticker, spec["terminalTicker"]) for r in original["dividends"]):
                raise ValueError("Unexpected market distribution for Fiserv")
            actions = []
        else:
            if any(nasdaq[day] != closes[(ticker, day)] for day in (forecast, exit_day)) or abs(nasdaq[forecast] - mark) > Decimal(".01"):
                raise ValueError(f"Terminal class or raw close did not reconcile for {ticker}")
            actions = issuer_cash(ticker, spec, raw, original, nasdaq, plan["sources"], evidence["marketSource"], first, exit_day)

        def path(start, stop):
            return {"status": "filled", "entry": start, "actions": actions,
                    "endQuotes": {sid: quoted(stop, nasdaq[stop], source)}}

        row.update({"terminalClassCorroborated": True, "reason": None,
                    "fromDecision": path(quoted(first, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), forecast),
                    "fromExecution": path(fill, exit_day)})
        positions[ticker] = {"securityId": sid, "paidDividends": len(actions), "entry": fill["close"],
                             "forecastExit": str(nasdaq[forecast]), "portfolioExit": str(nasdaq[exit_day])}
    return positions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "sector-differential-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "matched-operating-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Sector supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    anchors = {r["securityId"]: r for r in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        original[name.split("-")[0]].extend(SHARED["dolt_rows"](
            checked(args.market / name, digest), policy["decisionQuote"]["revision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    positions = reconcile(plan, raw, original, evidence, anchors, args.market, dates)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["sectorDifferentialSupplement"] = provenance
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
        raise ValueError("The supplement has a different set of modified holdings")
    if any(s["intended"] != previous["strategies"][name]["intended"] for name, s in report["strategies"].items()):
        raise ValueError("Frozen orders have changed")
    for position in positions.values():
        row = after[position["securityId"]]
        if any(row[key]["status"] != "observed" for key in ("fromDecision", "fromExecution")):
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
