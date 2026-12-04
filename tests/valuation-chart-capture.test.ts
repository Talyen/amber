import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("chart capture retries an incomplete close and preserves the selected source", () => {
  execFileSync("python3", ["-B", "-c", `
from datetime import datetime, timezone
import json
import runpy

module = runpy.run_path("scripts/valuation-research-company-public-packet.py")
capture = module["capture_chart"]
capture.__globals__["sleep"] = lambda _: None
mark = runpy.run_path("scripts/valuation-share-basis.py")["price_mark"]

stamp = int(datetime(2026, 12, 2, 15, 0, tzinfo=timezone.utc).timestamp())
def document(close, volume):
    return {"chart": {"result": [{"meta": {
        "symbol": "SNDK", "currency": "USD", "instrumentType": "EQUITY",
        "exchangeTimezoneName": "America/New_York", "exchangeName": "NMS",
    }, "timestamp": [stamp], "indicators": {"quote": [{"close": [close], "volume": [volume]}]}}]}}

class Source:
    def __init__(self, results):
        self.results = iter(results)
        self.urls = []
    def get(self, url, sec):
        self.urls.append(url)
        result = next(self.results)
        return json.dumps(result).encode(), result

primary = "https://query1.finance.yahoo.com/v8/finance/chart/SNDK"
empty = document(None, None)
chart = empty["chart"]["result"][0]
del chart["timestamp"]
chart["indicators"]["quote"] = [{}]
source = Source([empty] * 4)
raw, result, selected = capture(source, primary, "SNDK", "2026-12-02")
assert json.loads(raw) == empty and len(source.urls) == 4
assert mark(result, "SNDK", "Nasdaq", "2026-12-02", "2026-12-02") == (None, "same-session-price-unavailable")

source = Source([document(None, None), document(90.07, 117635300)])
raw, result, selected = capture(source, primary, "SNDK", "2026-12-02")
assert selected.startswith("https://query2.finance.yahoo.com/")
assert len(source.urls) == 2
assert json.loads(raw) == result
assert mark(result, "SNDK", "Nasdaq", "2026-12-02", "2026-12-02") == (90.07, None)

# Widen only the historical start when both hosts lack a completed daily bar.
from urllib.parse import urlsplit, parse_qs
ranged = primary + "?period1=1784851200&period2=1796342400&interval=1d&events=div%2Csplits"
source = Source([empty, empty, document(90.07, 117635300)])
raw, result, selected = capture(source, ranged, "SNDK", "2026-12-02")
query = parse_qs(urlsplit(selected).query)
assert query == dict(period1=["1784246400"], period2=["1796342400"], interval=["1d"], events=["div,splits"])
assert json.loads(raw) == result

# An unavailable session stays unavailable after retries, rather than
# substituting an earlier price.
source = Source([document(None, None)] * 4)
raw, result, selected = capture(source, primary, "SNDK", "2026-12-02")
assert len(source.urls) == 4
assert mark(result, "SNDK", "Nasdaq", "2026-12-02", "2026-12-02")[1] == "same-session-price-unavailable"
`]);
});
