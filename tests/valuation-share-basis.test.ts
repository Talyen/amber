import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("share units require both filed EPS periods and splits require the matching market event", () => {
  execFileSync("python3", ["-B", "-c", `
from datetime import datetime, timezone
import runpy
module = runpy.run_path("scripts/valuation-share-basis.py")
verify = module["share_unit_evidence"]
filing = {"accession": "a", "filed": "2026-11-01"}
periods = {term: {"start": year + "-07-01", "end": year + "-09-30"}
           for term, year in (("current", "2026"), ("prior", "2025"))}
def fact(term, value):
    return {**periods[term], "accn": "a", "filed": filing["filed"], "val": value}
shares = {"current": 700, "prior": 720}
tree = {"EarningsPerShareDiluted": {"units": {"USD/shares": [fact("current", 3), fact("prior", 2)]}},
        "NetIncomeLoss": {"units": {"USD": [fact("current", 2100000000), fact("prior", 1440000000)]}}}
assert verify(tree, filing, periods, shares)["scale"] == 1000000
tree["NetIncomeLossAvailableToCommonStockholdersDiluted"] = {"units": {"USD": [fact("current", 1), fact("current", 2)]}}
assert verify(tree, filing, periods, shares) is None
del tree["NetIncomeLossAvailableToCommonStockholdersDiluted"]
tree["NetIncomeLoss"]["units"]["USD"][1]["filed"] = "2026-12-31"
assert verify(tree, filing, periods, shares) is None
def stamp(day):
    return int(datetime.fromisoformat(day + "T17:00:00+00:00").timestamp())
mark = module["price_mark"]
chart = {"meta": {"symbol":"X", "currency":"USD", "instrumentType":"EQUITY",
                  "exchangeTimezoneName":"America/New_York", "exchangeName":"NMS"},
         "timestamp":[stamp("2026-09-30"),stamp("2026-12-02")],
         "indicators":{"quote":[{"close":[50,60], "volume":[10,20]}]},
         "events":{"splits":{"s":{"date":stamp("2026-11-20"), "numerator":8, "denominator":1}}}}
args = ({"chart":{"result":[chart]}}, "X", "Nasdaq", "2026-12-02", "2026-09-30")
assert mark(*args)[0] is None
assert mark(*args, [{"effective":"2026-11-20", "newPerOld":4}])[0] is None
assert mark(*args, [{"effective":"2026-11-20", "newPerOld":8}]) == (60.0, None)

prior_filing = {"accession": "original", "filed": "2026-10-30"}
split = [{"effective": "2026-11-20", "newPerOld": 8}]
prior = {"ticker": "X", "issuerId": "0000000001", "securityId": "Nasdaq:X",
         "filing": prior_filing, "comparablePeriods": {"current": {"end": "2026-09-30"}},
         "dilutedShareEvidence": {"splitEvidence": split}, "priceUsdPerShare": 60}
lookup = module["previous_quote"]
def previous(row=prior, issuer="0000000001", security="Nasdaq:X", filing=prior_filing, events=split):
    return lookup(row, "X", issuer, security, filing, "2026-09-30", events)
assert previous() == 60
assert previous(issuer="0000000002") is None
assert previous(security="NYSE:X") is None
assert previous(filing={"accession": "different"}) is None
assert previous(events=[]) is None
incomplete = {"chart": {"result": [{**chart,
    "indicators": {"quote": [{"close": [50, None], "volume": [10, None]}]}}]}}
missing = (incomplete, "X", "Nasdaq", "2026-12-02", "2026-09-30", split)
assert mark(*missing)[1] == "same-session-price-unavailable"
assert mark(*missing, previous()) == (60.0, None)
# A positive current close without volume is an incomplete but contradictory
# observation, so an older captured value cannot override it.
contradictory = {"chart": {"result": [{**chart,
    "indicators": {"quote": [{"close": [50, 65], "volume": [10, None]}]}}]}}
assert mark(contradictory, "X", "Nasdaq", "2026-12-02", "2026-09-30", split, previous())[1] == "same-session-price-unavailable"
matching = {"chart": {"result": [{**chart,
    "indicators": {"quote": [{"close": [50, 60.001], "volume": [10, None]}]}}]}}
assert mark(matching, "X", "Nasdaq", "2026-12-02", "2026-09-30", split, previous()) == (60.0, None)
missing_split = {"chart": {"result": [{**chart, "events": {}, "indicators": {
    "quote": [{"close": [50, None], "volume": [10, None]}]}}]}}
assert mark(missing_split, "X", "Nasdaq", "2026-12-02", "2026-09-30", split, previous())[1] == "filed-share-basis-needs-reconciliation"
wrong_identity = {"chart": {"result": [{**chart, "meta": {**chart["meta"], "symbol": "Y"},
    "indicators": {"quote": [{"close": [50, None], "volume": [10, None]}]}}]}}
assert mark(wrong_identity, "X", "Nasdaq", "2026-12-02", "2026-09-30", split, previous())[1] == "daily-price-or-exchange-identity-conflict"
`]);
});

test("previous quote inputs must match the published snapshot digest", () => {
  execFileSync("python3", ["-B", "-c", `
import gzip
import hashlib
import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory

load = runpy.run_path("scripts/valuation-universe-operating.py")["previous_inputs"]
data = json.dumps({"schemaVersion": 1, "formation": "2026-12-02",
                   "cutoffUtc": "2026-12-02T21:00:00+00:00", "companies": []}).encode()
with TemporaryDirectory() as directory:
    inputs = Path(directory) / "inputs.json.gz"
    snapshot = Path(directory) / "snapshot.json"
    inputs.write_bytes(gzip.compress(data))
    snapshot.write_text(json.dumps({"operating": {"inputSha256": hashlib.sha256(data).hexdigest(), "valued": [],
        "formationSession": "2026-12-02", "cutoffUtc": "2026-12-02T21:00:00+00:00"}}))
    assert load(inputs, snapshot)["data"]["formation"] == "2026-12-02"
    snapshot.write_text(json.dumps({"operating": {"inputSha256": "0" * 64}}))
    try:
        load(inputs, snapshot)
    except ValueError:
        pass
    else:
        raise AssertionError("A substituted prior input must be rejected.")
`]);
});
