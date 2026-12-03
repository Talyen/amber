"""Recover continuing equal-weight holdings with no distributions during the pilot."""

import argparse
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import re
import runpy
import subprocess

BASE = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-replacements.py"))
PILOT, SHARED, TRACK, DIVIDENDS = (BASE[k] for k in ("PILOT", "SHARED", "TRACK", "DIVIDENDS"))
checked, checksum, archive, read_archive, quoted = (BASE[k] for k in ("checked", "checksum", "archive", "read_archive", "quoted"))
CENT = Decimal(".01")


def check_distribution_history(raw, ticker, spec, first, end):
    for proof in spec["filings"]:
        DIVIDENDS["confirm_filing"](raw, proof)
    page = raw[f"{ticker.lower()}-nodiv-cash.htm"]
    if not re.search(rb"<title>" + ticker.encode() + rb" Dividends\s+(?:-|\|)", page):
        raise ValueError(f"Unexpected dividend-page identity for {ticker}")
    parsed = TRACK["REPLAY"]["table"](page)
    dates = [row[0] for row in parsed if len(row) == 5 and re.fullmatch(r"\d{4}-\d{2}-\d{2}", row[0])]
    empty = b"No dividends on record for this symbol." in page or b"No dividends found" in page
    if any(first <= day <= end for day in dates) or (not dates and not empty):
        raise ValueError(f"Unverified dividend-free window for {ticker}")
    if max((day for day in dates if day < first), default=None) != spec.get("lastEarlierExDate"):
        raise ValueError(f"Unexpected pre-window dividend history for {ticker}")
    if min((day for day in dates if day > end), default=None) != spec.get("firstLaterExDate"):
        raise ValueError(f"Unexpected post-window dividend history for {ticker}")


def add_paths(plan, raw, original, evidence, anchors, fund, dates):
    first, entry, forecast, exit_day = dates
    prices = SHARED["quote_rows"](original["closes"], "date")
    rows = {row["securityId"]: row for row in evidence["rows"]}
    corporate = {row["act_symbol"] for kind in ("dividends", "splits") for row in original[kind]}
    recoveries = {}
    for ticker, spec in plan["positions"].items():
        sid = spec["securityId"]
        row, anchor = rows[sid], anchors[sid]
        if (anchor["ticker"], anchor["issuerId"], row["reason"]) != (
                ticker, spec["issuerId"], "corporate-action-chain-unreviewed"):
            raise ValueError(f"Frozen security differs for {ticker}")
        if ticker in corporate or not row["terminalClassCorroborated"]:
            raise ValueError(f"Original archive has a share action or lacks a terminal identity for {ticker}")
        check_distribution_history(raw, ticker, spec, first, exit_day)
        isin = sid.removeprefix("ISIN:")
        mark = SHARED["terminal_nport"](fund, forecast, {isin})[isin]
        if abs(prices[(ticker, forecast)] - mark) > CENT:
            raise ValueError(f"Filed terminal value differs from the frozen class for {ticker}")
        fill = row["fromExecution"]["entry"]
        if fill["session"] != entry or Decimal(str(fill["close"])) != prices[(ticker, entry)]:
            raise ValueError(f"Frozen entry differs for {ticker}")
        key = ticker.lower()
        ends = (forecast, exit_day)
        basis_factor = Decimal(spec.get("vendorBasisFactor", 1))
        if not spec.get("noNasdaqHistory"):
            file = f"{key}-nodiv-hist.json"
            closes = TRACK["nasdaq_closes"](raw[file], ticker)
            if (min(closes), max(closes), len(closes)) != (plan["firstNasdaqSession"], exit_day, plan["nasdaqSessions"]):
                raise ValueError(f"Incomplete exchange history for {ticker}")
            checkpoints = {day for symbol, day in prices if symbol == ticker and min(closes) <= day <= exit_day}
            if len(checkpoints) < 4 or not set(ends).issubset(checkpoints) or not checkpoints.issubset(closes):
                raise ValueError(f"Missing independent price checkpoints for {ticker}")
            for day in sorted(checkpoints):
                if (closes[day] * basis_factor).quantize(CENT, rounding=ROUND_HALF_UP) != prices[(ticker, day)]:
                    raise ValueError(f"Original and exchange marks differ for {ticker} {day}")
        if basis_factor != 1 or spec.get("noNasdaqHistory"):
            file = f"{key}-nodiv-chart.htm"
            second = BASE["archived_closes"](raw[file])
            if any(second.get(day) != (prices[(ticker, day)] / basis_factor).quantize(CENT, rounding=ROUND_HALF_UP) for day in ends):
                raise ValueError(f"Missing independent close confirmation for {ticker}")
        source = evidence["marketSource"] if basis_factor != 1 else plan["sources"][file]["source"]

        def path(start, stop):
            return {"status": "filled", "entry": start, "actions": [],
                    "endQuotes": {sid: quoted(stop, prices[(ticker, stop)], source)}}

        row.update({"reason": None, "fromDecision": path(quoted(first, Decimal(str(anchor["decisionPrice"])), "Frozen decision ledger"), forecast),
                    "fromExecution": path(fill, exit_day)})
        recoveries[ticker] = {"securityId": sid, "entryClose": fill["close"], "forecastExitClose": str(prices[(ticker, forecast)]),
                              "portfolioExitClose": str(prices[(ticker, exit_day)]), "vendorPriceBasisFactor": str(basis_factor)}
    return recoveries


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "market", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registration = (PILOT / "continuing-control-wealth-registration.json").read_bytes()
    plan = json.loads(registration)
    prior = json.loads(checked(PILOT / "sector-differential-wealth-receipt.json", plan["priorReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Control supplement belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    anchors = {r["securityId"]: r for r in map(json.loads, checked(
        PILOT / "decision-v2/decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    original = defaultdict(list)
    for name, digest in evidence["marketArtifacts"].items():
        kind = name.split("-")[0]
        if kind in ("closes", "dividends", "splits"):
            original[kind].extend(SHARED["dolt_rows"](checked(args.market / name, digest), policy["decisionQuote"]["revision"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    dates = tuple(freeze[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    xml, = args.market.glob(f"{dates[2]}-spy-*.xml")
    fund = checked(xml, evidence["terminalHoldingsSha256"])
    positions = add_paths(plan, raw, original, evidence, anchors, fund, dates)
    provenance = {"registrationSha256": checksum(registration), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["continuingControlSupplement"] = provenance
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
        raise ValueError("The supplement changed a different set of holdings")
    if any(s != previous["strategies"][name] for name, s in report["strategies"].items() if name != "eligible-equal-weight"):
        raise ValueError("The original ranked portfolio changed")
    for position in positions.values():
        row = after[position["securityId"]]
        if any(row[k]["status"] != "observed" for k in ("fromDecision", "fromExecution")):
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
