"""Bind fixed-cash exit terms to the corroborated June 2020 entry prices."""

import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy


ALERTS = runpy.run_path(str(Path(__file__).with_name("valuation-research-historical-nasdaq-alerts.py")))
EDGAR = "https://www.sec.gov/Archives/edgar/data/"

# These filings cover distributions from entry to closing. The closing filings
# establish the amount owed to ordinary common holders and the effective date.
REVIEWED = {
    "MTSC": {"effective": "2021-04-07", "filedDateText": "April 7, 2021", "filings": {
        "MTSC-2020-10k": ("68709/000006870920000047/mtsc-20201003.htm", "suspension of our quarterly cash dividend"),
        "MTSC-2021-10q": ("68709/000006870921000004/mtsc-20210102.htm", "Dividends declared per share $ — $ 0.30"),
        "MTSC-proxy": ("68709/000149315221002028/formdefm14a.htm", "declare, set aside, make or pay any dividend or other distribution"),
        "MTSC-close": ("68709/000149315221008209/form8-k.htm", "closing on April 7, 2021"),
    }},
    "VRTU": {"effective": "2021-02-11", "filedDateText": "February 11, 2021", "filings": {
        "VRTU-proxy": ("1207074/000110465920116258/tm2032423-3_defm14a.htm", "never declared or paid any cash dividends on Virtusa common stock"),
        "VRTU-close": ("1207074/000110465921020738/a21-6112_3s8pos.htm", "On February 11, 2021, pursuant to an Agreement and Plan of Merger"),
    }},
}


def exact_cash_terms(raw, ticker, security):
    fields = ALERTS["notice_fields"](raw)
    expected = re.fullmatch(r"ISIN:US([A-Z0-9]{9})\d", security)
    if not expected or fields["cusip"] != [expected[1]] or fields["symbol"] != [ticker] or len(fields["merger consideration"]) != 1:
        return None
    amount = re.fullmatch(r"\$(\d+\.\d{2})(?: in cash)? for each share held\.?", fields["merger consideration"][0])
    if not amount:
        return None
    last_trade, = fields["last trading date"]
    return amount[1], datetime.strptime(last_trade, "%B %d, %Y").date().isoformat()


def reviewed_filings(folder, ticker, amount):
    review = REVIEWED[ticker]
    filings = {}
    for name, (path, pattern) in review["filings"].items():
        raw = (folder / f"{name}.html").read_bytes()
        body = ALERTS["text"](raw.decode())
        if pattern not in body:
            raise ValueError(f"The filed evidence changed: {name}")
        if name.endswith("-close") and (review["filedDateText"] not in body or f"right to receive ${amount} in cash" not in body):
            raise ValueError(f"The closing filing disagrees with the Nasdaq terms: {ticker}")
        filings[name] = {"url": EDGAR + path, "sha256": sha256(raw).hexdigest()}
    return {"effective": review["effective"], "filings": filings}


def screen(root):
    scope = ALERTS["SCOPE"]
    study = root / scope
    research = ALERTS["RESEARCH"]
    entries, entries_sha = ALERTS["read_json"](research / f"{scope}-exit-entries.json")
    alerts, alerts_sha = ALERTS["read_json"](research / f"{scope}-nasdaq-alerts.json")
    formation, formation_sha = ALERTS["read_json"](study / "formation.json")
    coverage, coverage_sha = ALERTS["read_json"](study / "private-market-positions.json")
    if (entries["alertReceiptSha256"] != alerts_sha or entries["coverageSha256"] != coverage_sha
            or any(x["formationSha256"] != formation_sha for x in (entries, alerts, coverage))):
        raise ValueError("The entry and alert receipts require the original pilot freeze")
    window = alerts["publicationWindow"]
    alert_dir = study / "nasdaq-action-headlines"
    matched, indexes, _ = ALERTS["matched_headlines"](alert_dir, formation["securities"], window["first"], window["last"])
    if {str(year): pin for year, pin in indexes.items()} != alerts["indexes"]:
        raise ValueError("The alert indexes differ from the registered receipt")
    market = {row["securityId"]: row for row in coverage["positions"]}
    results = {}
    for security, position in entries["positions"].items():
        if position["entry"]["status"] != "exact-match" or position["decision"]["status"] != "exact-match":
            continue
        ticker = position["ticker"]
        for key in sorted(matched[security]):
            raw = (alert_dir / f"{key}.html").read_bytes()
            terms = exact_cash_terms(raw, ticker, security)
            if terms is None:
                continue
            amount, last_trade = terms
            if security in results or not entries["entrySession"] < last_trade < window["last"]:
                raise ValueError(f"Ambiguous or out-of-window cash exit for {ticker}")
            row = {"ticker": ticker, "lastTrade": last_trade, "cashPerShare": amount,
                   "nasdaqNotice": {"url": ALERTS["ALERT_URL"] + key, "sha256": sha256(raw).hexdigest()}}
            if ticker in REVIEWED:
                if market[security]["splitSignal"] or market[security]["cashLeads"]:
                    raise ValueError(f"Unreconciled split or cash lead for {ticker}")
                row["reviewedHoldingPath"] = reviewed_filings(study / "cash-exit-filings", ticker, amount)
            results[security] = row
    return {"schemaVersion": 1, "formationSha256": formation_sha, "entryReceiptSha256": entries_sha,
            "fixedCashExitTerms": results,
            "interpretation": "The reviewed holding paths contain no prior common distributions. Closing filings establish legal consideration. Beneficial account receipt dates remain unknown."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    print(json.dumps(screen(args.archive), indent=2, sort_keys=True))
