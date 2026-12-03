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
`]);
});
