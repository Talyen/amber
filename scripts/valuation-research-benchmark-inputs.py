"""Normalize a no-cost delivery of closes and sponsor cash for registered ETFs."""

import argparse
from datetime import date
from hashlib import sha256
import json
from pathlib import Path
import runpy


AUDIT = runpy.run_path(str(Path(__file__).with_name("valuation-research-benchmark-sources.py")))
QUOTES = runpy.run_path(str(Path(__file__).with_name("valuation-research-benchmark-quotes.py")))
SPONSORS = {
    "SPY": ("state-street-distributions.xlsx", "State Street SPDR historical distributions"),
    "MDY": ("state-street-distributions.xlsx", "State Street SPDR historical distributions"),
    "IJR": ("ishares-ijr.xls", "iShares IJR distributions"),
}


def normalize(folder, first, last):
    if first >= last:
        raise ValueError("The holding window requires distinct first and last sessions.")
    sources = {}
    output = {}
    comparison = []

    def read(name):
        if Path(name).name != name or name in {"", ".", ".."}:
            raise ValueError("Supply a local benchmark source filename.")
        raw = (folder / name).read_bytes()
        pin = {"name": name, "sha256": sha256(raw).hexdigest()}
        sources[name] = pin
        return raw, pin["sha256"]

    def window(values):
        return {day: value for day, value in values.items() if first <= day <= last}

    reviews = {}
    review_pin = None
    if (folder / "benchmark-close-review.json").exists():
        document, review_pin = read("benchmark-close-review.json")
        review_data = json.loads(document)
        if review_data["schemaVersion"] != 1:
            raise ValueError("Unknown closing price review format.")
        for row in review_data["rows"]:
            key = row["ticker"], date.fromisoformat(row["session"]).isoformat()
            if key in reviews or key[0] not in SPONSORS:
                raise ValueError("Duplicate or unregistered closing price review.")
            reviews[key] = row

    date_from_quote = QUOTES["session"]
    price_from_quote = QUOTES["usd"]
    used_reviews = set()
    for ticker, (distributions_file, sponsor) in SPONSORS.items():
        yahoo, yahoo_pin = read(f"{ticker}-yahoo.json")
        prices, dividends = QUOTES["series"](yahoo, {"ticker": ticker, "exchange": "PCX"})
        shared = {}
        market_pins = [yahoo_pin]
        corrections = []
        for file in sorted(folder.glob(f"{ticker}-nasdaq*.json")):
            raw, market_pin = read(file.name)
            market_pins.append(market_pin)
            response = json.loads(raw)
            data = response["data"]
            listings = data["tradesTable"]["rows"]
            if response["status"]["rCode"] != 200 or data["symbol"] != ticker or len(listings) != data["totalRecords"]:
                raise ValueError(f"Invalid or incomplete Nasdaq close series for {ticker}.")
            days = [date_from_quote(row["date"]) for row in listings]
            if len(days) != len(set(days)):
                raise ValueError(f"Duplicate Nasdaq close session for {ticker}.")
            for day, quote in zip(days, listings):
                if not first <= day <= last:
                    continue
                value = price_from_quote(quote["close"])
                volume = quote["volume"].replace(",", "")
                if not value.is_finite() or value <= 0 or not volume.isdigit() or int(volume) <= 0 or value != prices.get(day):
                    correction = reviews.get((ticker, day))
                    if (not correction or correction["nasdaqClose"] != str(value)
                            or correction["nasdaqVolume"] != quote["volume"]
                            or price_from_quote(correction["verifiedClose"]) != prices.get(day)
                            or not correction["source"].startswith("https://") or not correction["reason"].strip()):
                        raise ValueError(f"No corroborated close for {ticker} on {day}.")
                    source = correction["supportingFile"]
                    filing, evidence_pin = read(source["name"])
                    if not filing or evidence_pin != source["sha256"]:
                        raise ValueError(f"Closing price review source changed for {ticker} on {day}.")
                    value = prices[day]
                    market_pins.extend([review_pin, evidence_pin])
                    if (ticker, day) not in used_reviews:
                        corrections.append(correction)
                    used_reviews.add((ticker, day))
                if day in shared and shared[day] != value:
                    raise ValueError(f"Overlapping Nasdaq pages disagree for {ticker} on {day}.")
                shared[day] = value
        if first not in shared or last not in shared or shared != window(prices):
            raise ValueError(f"Nasdaq and Yahoo do not confirm the same closes throughout the window for {ticker}.")
        source, distributions_pin = read(distributions_file)
        sponsor_cash = AUDIT["ishares_distributions"](source, first, last) if ticker == "IJR" else (
            AUDIT["state_street_distributions"](source, ticker, first, last))
        vendor_cash = window(dividends)
        if not sponsor_cash.keys() <= shared.keys() or not vendor_cash.keys() <= sponsor_cash.keys():
            raise ValueError(f"Price sessions or sponsor distribution coverage could not be verified for {ticker}.")
        output[f"{ticker}-benchmark-inputs.json"] = {
            "schemaVersion": 1, "id": ticker, "currency": "USD",
            "closeBasis": "nominal-regular-session-close", "cashBasis": "post-split-share",
            "closeSource": ("Nasdaq historical closing prices corroborated by Yahoo Finance and reviewed source records"
                            if corrections else "Nasdaq historical closing prices corroborated by Yahoo Finance"),
            "actionSource": sponsor,
            "closeSourceSha256s": list(dict.fromkeys(market_pins)), "actionSourceSha256s": [distributions_pin],
            "actionCoverage": {"from": first, "through": last},
            "closes": [{"session": day, "close": float(value)} for day, value in sorted(shared.items())],
            "actions": [{"session": day, "cashPerShare": float(value)} for day, value in sorted(sponsor_cash.items())],
        }
        comparison.append({
            "ticker": ticker, "closeSessions": len(shared), "sponsorDistributions": len(sponsor_cash),
            "sponsorOnlyDates": sorted(sponsor_cash.keys() - vendor_cash.keys()),
            "amountDifferences": [{"date": day, "sponsor": str(sponsor_cash[day]), "quoteVendor": str(vendor_cash[day])}
                                  for day in sorted(vendor_cash) if vendor_cash[day] != sponsor_cash[day]],
            "grossGrowth": float(AUDIT["growth"](shared, sponsor_cash, first, last)),
            **({"reviewedPriceCorrections": corrections} if corrections else {}),
        })
    if used_reviews != {key for key in reviews if first <= key[1] <= last}:
        raise ValueError("A reviewed price exception did not match the downloaded market records.")
    return output, sources, comparison


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_directory", type=Path)
    parser.add_argument("from_date", type=date.fromisoformat)
    parser.add_argument("through_date", type=date.fromisoformat)
    parser.add_argument("output_directory", type=Path)
    args = parser.parse_args()
    first, last = args.from_date.isoformat(), args.through_date.isoformat()
    files, sources, comparisons = normalize(args.source_directory, first, last)
    market_pins = list(sources.values())
    inputs = []
    for name, payload in files.items():
        content = (json.dumps(payload, indent=2) + "\n").encode()
        with (args.output_directory / name).open("xb") as file:
            file.write(content)
        inputs.append({"name": name, "sha256": sha256(content).hexdigest()})
    report = {"schemaVersion": 1, "from": first, "through": last,
              "runnerSha256": sha256(Path(__file__).read_bytes()).hexdigest(),
              "benchmarkInputs": inputs, "supportingFiles": market_pins + inputs, "benchmarks": comparisons}
    print(json.dumps(report, indent=2))
