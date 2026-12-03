"""Screen free SEC trading activity against the original large-cap pilot holdings."""

import argparse
from collections import defaultdict
import csv
from hashlib import sha256
from io import TextIOWrapper
import json
from pathlib import Path
import runpy
from zipfile import ZipFile


DELIVERY = runpy.run_path(str(Path(__file__).with_name("valuation-research-market-delivery.py")))
PILOT = DELIVERY["PILOT"]
DOWNLOADS = "https://www.sec.gov/files/opa/data/market-structure/metrics-individual-security"
LIT_VOLUME = "LitVol('000)"


def normalized(symbol):
    return symbol.upper().replace(".", "-")


def dated_activity(directory, date):
    year, month = date.split("-")[:2]
    quarter = (int(month) - 1) // 3 + 1
    filename = f"{year}_q{quarter}.zip"
    csv_name = f"q{quarter}_{year}_all.csv"
    path = directory / filename
    rows = defaultdict(list)
    with ZipFile(path) as archive, archive.open(csv_name) as raw:
        reader = csv.DictReader(TextIOWrapper(raw, encoding="utf-8-sig", newline=""))
        if not {"Date", "Ticker", "Security", "LitTrades", LIT_VOLUME} <= set(reader.fieldnames or []):
            raise ValueError(f"Unexpected SEC trading metrics fields in {csv_name}")
        for row in reader:
            if row["Date"] == date.replace("-", "") and row["Security"] == "Stock":
                rows[normalized(row["Ticker"])].append(row)
    if not rows:
        raise ValueError(f"Missing SEC trading session {date}")
    proof = {"url": f"{DOWNLOADS}/individual_security_{filename}",
             "sha256": sha256(path.read_bytes()).hexdigest(), "member": csv_name}
    return rows, proof


def summary(holdings, faces, daily_rows):
    mapped = [faces[key]["ticker"] for key in sorted(holdings) if faces[key]["ticker"]]
    seen = [daily_rows.get(normalized(ticker), []) for ticker in mapped]
    matched = [items[0] for items in seen if len(items) == 1]
    positive = [row for row in matched if float(row["LitTrades"] or 0) > 0 and float(row[LIT_VOLUME] or 0) > 0]
    return {"securities": len(holdings), "tickerLeads": len(mapped), "unambiguousTickerRows": len(matched),
            "positiveLitTradesAndVolume": len(positive)}


def screen(directory):
    manifest, _, reference, faces, _, raw, _ = DELIVERY["reference_inputs"]()
    portfolio_bytes = (PILOT / "decision-v2/portfolios.json").read_bytes()
    decision_manifest = json.loads((PILOT / "decision-v2/manifest.json").read_bytes())
    portfolio_hash = sha256(portfolio_bytes).hexdigest()
    if portfolio_hash != decision_manifest["artifacts"]["portfolios.json"]:
        raise ValueError("The original selected weights have changed")
    portfolios = json.loads(portfolio_bytes)
    portfolio_groups = {name: {item["securityId"] for item in portfolio["intended"]}
                        for name, portfolio in portfolios.items()}
    quarter = json.loads(DELIVERY["checked"](PILOT / "registration.json", decision_manifest["registrationSha256"]))
    roster = json.loads(DELIVERY["checked"](PILOT / quarter["roster"]["path"], quarter["roster"]["sha256"]))
    decisions = {row["securityId"] for row in roster["rows"] if row["disposition"] == "candidate-equity"}
    outcomes = json.loads(raw)["rows"]
    recorded_entries = {row["securityId"] for row in outcomes if row.get("fromExecution", {}).get("entry")}
    dates = {key: quarter[key][:10] for key in ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt")}
    checks = []
    for key, date in dates.items():
        activity, proof = dated_activity(directory, date)
        checks.append({"clock": key, "date": date, "source": proof,
                       "originalEquities": summary(decisions, faces, activity),
                       "holdingsWithRecordedEntry": summary(recorded_entries, faces, activity),
                       "portfolios": {name: summary(group, faces, activity) for name, group in portfolio_groups.items()}})
    return {"schemaVersion": 1, "mode": "dated SEC trading activity corroboration by ticker",
            "scope": "The SEC reports lit trades and volume from market feeds. A ticker match does not establish permanent security identity or an auction price. A missing row may reflect a merger, ticker change, sampling limit, or no activity. These observations do not establish shareholder proceeds.",
            "decisionManifestSha256": manifest, "referenceReceiptSha256": reference,
            "intendedPortfoliosSha256": portfolio_hash, "runnerSha256": sha256(Path(__file__).read_bytes()).hexdigest(),
            "sessions": checks}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    print(json.dumps(screen(args.directory), indent=2))
