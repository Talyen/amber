"""Verify formation marks and latest share units for the September price extension."""

import argparse
import csv
from decimal import Decimal
import gzip
from hashlib import sha256
from html.parser import HTMLParser
import io
import json
from pathlib import Path
import runpy
from xml.etree import ElementTree as XML

from valuation_research_share_cover import verify_share_cover


REGISTRATION = Path(__file__).resolve().parents[1] / "research/valuation/fair-value-september-2023-price-extension-registration.json"


def checked(path, digest):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError(f"Changed formation source: {path.name}")
    return raw


class PageText(HTMLParser):
    def __init__(self, raw):
        super().__init__()
        self.parts = []
        self.feed(raw.decode("utf-8"))

    def handle_data(self, data):
        self.parts.append(data)

    def text(self):
        return " ".join(" ".join(self.parts).split()).lower()


def latest_share_values(raw, filing, fact):
    document = XML.fromstring(raw)
    contexts = {node.get("id") for node in document.findall("{*}context")
                if node.findtext("{*}entity/{*}identifier") == filing["cik"]
                and node.findtext("{*}period/{*}startDate") == fact["start"]
                and node.findtext("{*}period/{*}endDate") == fact["end"]
                and node.find(".//{*}segment") is None and node.find(".//{*}scenario") is None}
    units = {node.get("id") for node in document.findall("{*}unit")
             if (node.findtext("{*}measure") or "").split(":")[-1] == "shares"}
    return {Decimal(node.text) for node in document.findall("{*}" + fact["tag"])
            if node.get("contextRef") in contexts and node.get("unitRef") in units and node.text}


def verify(bundle):
    registration_bytes = REGISTRATION.read_bytes()
    registration = json.loads(registration_bytes)
    day = registration["formation"]
    ledger = json.loads(checked(bundle / "financial-ledger.json", registration["financialLedgerSha256"]))
    split_inputs = json.loads(checked(bundle / "split-inputs.json", registration["splitInputsSha256"]))
    persisted_shares = json.loads(checked(bundle / "share-proof.json", registration["shareProofSha256"]))
    covers = json.loads(checked(bundle / "share-ledger.json", persisted_shares["coverLedgerSha256"]))
    actions = list(csv.DictReader(io.StringIO(checked(bundle / "market-splits.csv", registration["marketSplitVintageSha256"]).decode())))
    intake = json.loads(checked(bundle / "formation-intake.json", registration["formationIntakeSha256"]))
    assert intake["decision"]["date"] == day
    fund_pins = {item["fund"]: item for item in intake["funds"]}
    fund_marks = runpy.run_path(str(Path(__file__).with_name("valuation-research-cta-price-screen.py")))["fund_marks"]
    marks = []
    for fund, filer in [("spy-sept", "0000884394"), ("ivv-sept", "0001100663")]:
        fund_path = bundle / (fund + ".xml")
        checked(fund_path, fund_pins[fund]["xmlSha256"])
        marks.append(fund_marks(fund_path, "2023-09-30", filer))

    financial_by_id = {row["securityId"]: row for row in ledger}
    inputs_by_id = {row["securityId"]: row for row in split_inputs["cases"]}
    covers_by_id = {row["securityId"]: row for row in covers}
    sources_by_ticker = {row["ticker"]: row for row in registration["splitConfirmations"]}
    result = []
    for proof in persisted_shares["rows"]:
        security_id, ticker = proof["securityId"], proof["ticker"]
        evidence = inputs_by_id[security_id]["inputs"]
        filing = evidence["filing"]
        assert filing["acceptedAt"] < registration["closeAt"] and filing["filed"] <= day
        row = financial_by_id[security_id]
        assert row["evidence"]["status"] == "split-in-formation-share-history" and row["ticker"] == ticker and row["cik"] == filing["cik"]
        positive_split = sources_by_ticker[ticker]
        notice = PageText(checked(bundle / positive_split["file"], positive_split["sha256"])).text()
        assert positive_split["dateStatement"].lower() in notice and positive_split["ratioStatement"].lower() in notice
        assert positive_split["session"] == proof["marketSplitLeadThrough"]
        assert max(action["ex_date"] for action in actions if action["act_symbol"] == ticker and action["ex_date"] <= day) == positive_split["session"]
        [fact] = proof["latestShareFacts"]
        assert fact["accession"] == filing["accession"] and fact["end"] == filing["periodEnd"]
        assert positive_split["session"] < fact["start"] < fact["end"] <= proof["outstandingSharesDate"] <= day
        cover = covers_by_id[security_id]
        assert cover["cik"] == filing["cik"] and cover["ticker"] == ticker and cover["accession"] == filing["accession"]
        cover_name = f'{filing["cik"]}-{filing["accession"]}.xml.gz'
        raw_cover = gzip.decompress((bundle / cover_name).read_bytes())
        assert sha256(raw_cover).hexdigest() == proof["sourceSha256"] == cover["sha256"]
        status, period, _, _, shares = verify_share_cover(raw_cover, filing["cik"], filing["periodEnd"], filing["acceptedAt"],
                                                           ticker, row["exchange"], exact_date=True)
        assert status == "verified-single-class-cover" and period == filing["periodEnd"]
        assert shares == [(proof["outstandingSharesDate"], proof["outstandingShares"])]
        assert latest_share_values(raw_cover, filing, fact) == {Decimal(fact["shares"])}
        assert Decimal(str(evidence["annuals"][-1]["dilutedShares"])) * 1000000 == Decimal(fact["shares"])
        assert Decimal(2) / 3 <= Decimal(fact["shares"]) / proof["outstandingShares"] <= Decimal("1.5")
        price = Decimal(row["quote"]["close"])
        assert price > 0 and all(fund[security_id] == price for fund in marks)
        result.append({"securityId": security_id, "ticker": ticker, "formationClose": str(price), "coverSha256": proof["sourceSha256"],
                       "outstandingShares": proof["outstandingShares"], "dilutedShares": fact["shares"],
                       "confirmedSplitSession": positive_split["session"], "splitConfirmationSha256": positive_split["sha256"]})
    assert {row["ticker"] for row in result} == set(sources_by_ticker)
    return {"role": "price-only-formation-proof", "registrationSha256": sha256(registration_bytes).hexdigest(), "formation": day,
            "fundSources": [fund_pins[name] for name in ("spy-sept", "ivv-sept")], "rows": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    print(json.dumps(verify(parser.parse_args().bundle), indent=2))
