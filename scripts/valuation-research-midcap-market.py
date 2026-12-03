import concurrent.futures
import json
import re
import subprocess
import sys
from pathlib import Path
from time import sleep
from urllib.parse import urlencode

root = Path(sys.argv[1])
roster = json.loads((root / "roster.json").read_text())
include_unpriced = "--include-unpriced" in sys.argv[2:]
tickers = sorted({row["ticker"] for row in roster
                  if row["disposition"] == "candidate" and (include_unpriced or row["priceLead"])})
assert all(re.fullmatch(r"[A-Z0-9.\-]+", ticker) for ticker in tickers)
revision = "slqdfati3pid08mhdgcva29g1a5mfshh"
endpoint = "https://www.dolthub.com/api/v1alpha1/post-no-preference/stocks/master"
tasks = {}
for i in range(0, len(tickers), 20):
    keys = ",".join("'" + x + "'" for x in tickers[i:i + 20])
    clause = f"WHERE act_symbol IN ({keys})"
    tasks[f"decisions-{i//20+1}"] = (
        f"SELECT act_symbol,date,close,volume FROM ohlcv AS OF '{revision}' {clause} "
        "AND date='2023-09-29' AND volume>0 ORDER BY act_symbol,date LIMIT 500"
    )
    tasks[f"splits-{i//20+1}"] = (
        f"SELECT act_symbol,ex_date,to_factor,for_factor FROM split AS OF '{revision}' {clause} "
        "AND ex_date>'2019-12-31' AND ex_date<='2023-09-29' ORDER BY act_symbol,ex_date LIMIT 500"
    )
archive = root / ("all-candidate-market" if include_unpriced else "formation-market")
archive.mkdir(exist_ok=True)
def fetch(item):
    name, query = item
    destination = archive / (name + ".json")
    url = f"{endpoint}?{urlencode({'q':query})}"
    cached = destination.exists()
    for attempt in range(3):
        raw = destination.read_bytes() if cached else subprocess.run(
            ["curl", "-fsSL", "--retry", "1", "--max-time", "55", url], check=True, capture_output=True,
        ).stdout
        result = json.loads(raw)
        if result["query_execution_status"] == "Success" and result["sql_query"] == query:
            if not cached:
                destination.write_bytes(raw)
            return name, len(result["rows"])
        message = result.get("query_execution_message", "")
        if cached or "context deadline exceeded" not in message or attempt == 2:
            raise ValueError(f"Unexpected {name} market archive response: {message}")
        sleep(attempt + 1)
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    for task, rows in pool.map(fetch, tasks.items()):
        print(task, rows, flush=True)
