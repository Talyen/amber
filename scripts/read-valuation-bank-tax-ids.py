"""Read the public employer IDs for an explicitly scoped holding-company period."""

import csv
import gzip
from io import TextIOWrapper
import json
import re
import sys


def read_employer_ids(source, period, requested):
    matches = {}
    with TextIOWrapper(gzip.GzipFile(fileobj=source), encoding="utf-8-sig", newline="") as file:
        for row in csv.DictReader(file):
            rssd = row["RSSD9001"]
            if rssd not in requested or row["RSSD9999"] != period:
                continue
            if rssd in matches or int(row["BHCK2170"] or 0) <= 0:
                raise ValueError(f"Expected a unique consolidated report for RSSD {rssd} on {period}")
            tax = row["RSSD6191"].strip()
            matches[rssd] = tax.zfill(9) if re.fullmatch(r"\d{1,9}", tax) and 0 < int(tax) < 999999999 else None
    if set(matches) != requested:
        raise ValueError(f"A requested RSSD does not have a report for {period}")
    return matches


if __name__ == "__main__":
    if len(sys.argv) < 3 or not re.fullmatch(r"\d{8}", sys.argv[1]):
        raise SystemExit("Usage: read-valuation-bank-tax-ids.py YYYYMMDD RSSD... < CHICAGO_FED_CSV_GZIP")
    print(json.dumps(read_employer_ids(sys.stdin.buffer, sys.argv[1], set(sys.argv[2:]))))
