"""Collect consolidated SEC share counts from the exact original filing accessions."""
import argparse
from calendar import monthrange
from datetime import date
import gzip
import hashlib
import json
from pathlib import Path
import time
from urllib.request import Request, urlopen


def compact_facts(company, filing, formation):
    output = set()
    for taxonomy, tag in (("dei", "EntityCommonStockSharesOutstanding"),
                          ("us-gaap", "WeightedAverageNumberOfDilutedSharesOutstanding")):
        records = company["facts"].get(taxonomy, {}).get(tag, {}).get("units", {}).get("shares", [])
        for record in records:
            if (record["accn"] != filing["accession"] or record["form"] != filing["form"]
                    or record["filed"] != filing["filed"] or record["end"] > formation or record["val"] <= 0):
                continue
            if taxonomy == "dei" and "start" not in record:
                quarters = 0
            elif taxonomy == "us-gaap" and "start" in record:
                days = (date.fromisoformat(record["end"]) - date.fromisoformat(record["start"])).days + 1
                if 77 <= days <= 105:
                    quarters = 1
                elif 350 <= days <= 380:
                    quarters = 4
                else:
                    continue
            else:
                continue
            end = date.fromisoformat(record["end"])
            if quarters:
                # SEC quarterly num.txt stores fiscal ends at the nearest month end.
                last = end.replace(day=monthrange(end.year, end.month)[1])
                prior = date.fromordinal(end.replace(day=1).toordinal() - 1)
                end = min((last, prior), key=lambda value: abs(value - end))
            output.add((tag, end.strftime("%Y%m%d"), quarters, record["val"]))
    return sorted(output)


def fetch(cik, cache, user_agent):
    url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
    for attempt in range(3):
        try:
            with urlopen(Request(url, headers={"User-Agent": user_agent}), timeout=30) as response:
                raw = response.read()
            if str(json.loads(raw)["cik"]).zfill(10) != cik:
                raise ValueError(f"Unexpected issuer at {url}")
            cache.write_bytes(gzip.compress(raw, mtime=0))
            return
        except OSError:
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("formation_input", type=Path)
    parser.add_argument("cache", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--existing-cache", type=Path, action="append", default=[])
    parser.add_argument("--user-agent", required=True)
    args = parser.parse_args()
    raw = json.loads(args.formation_input.read_bytes())
    (day, admitted), = raw["inputRows"].items()
    targets = admitted + [row for row in raw["excluded"] if row["reason"] == "unverified-formation-share-count"]
    args.cache.mkdir(parents=True, exist_ok=True)
    facts, sources = {}, {}
    for row in sorted(targets, key=lambda item: item["issuerId"]):
        cik, filing = row["issuerId"], row["filing"]
        filename = cik + ".json.gz"
        path = next((p / filename for p in [args.cache, *args.existing_cache] if (p / filename).is_file()), None)
        if path is None:
            time.sleep(0.15)
            path = args.cache / filename
            fetch(cik, path, args.user_agent)
        content = gzip.decompress(path.read_bytes())
        company = json.loads(content)
        if str(company["cik"]).zfill(10) != cik:
            raise ValueError(f"Wrong issuer in {path}")
        accession = filing["accession"]
        facts[accession] = compact_facts(company, filing, day)
        sources[accession] = {"cik": cik, "filed": filing["filed"], "form": filing["form"],
                              "companyfactsSha256": hashlib.sha256(content).hexdigest()}
    args.output.write_text(json.dumps(facts, sort_keys=True, separators=(",", ":")) + "\n")
    args.output.with_suffix(".sources.json").write_text(json.dumps(sources, sort_keys=True, indent=2) + "\n")


if __name__ == "__main__":
    main()
