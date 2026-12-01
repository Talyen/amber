"""Archive the public Nasdaq Close/Last and official closing price tables."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from hashlib import sha256
from http.client import HTTPException
import json
from pathlib import Path
import re
from threading import Event, Lock
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"),
    "Accept": "application/json, text/plain, */*",
    "Origin": "https://www.nasdaq.com",
    "Referer": "https://www.nasdaq.com/",
}


def close_and_volume(raw, ticker, day):
    document = json.loads(raw)
    data = document.get("data")
    if document["status"]["rCode"] != 200 or not data or data["symbol"] != ticker:
        return None
    rows = data["tradesTable"]["rows"]
    if not rows or len(rows) != data["totalRecords"]:
        return None
    days = [datetime.strptime(row["date"], "%m/%d/%Y").date() for row in rows]
    if len(set(days)) != len(rows) or any(session > day for session in days) or day not in days:
        return None
    target = rows[days.index(day)]
    price = Decimal(target["close"].removeprefix("$").replace(",", ""))
    volume = int(target["volume"].replace(",", ""))
    if price.is_finite() and price > 0 and volume > 0:
        return price, volume
    return None


def official_close(raw, ticker, day):
    document = json.loads(raw)
    data = document.get("data")
    if document["status"]["rCode"] != 200 or not data or data["headers"] != {
            "date": "Trade Date", "price": "Nasdaq Closing Price"}:
        return None
    table = data["nocp"]["nocpTable"]
    chart = data["nocp"]["nocpChart"]
    prices = {Decimal(row["price"].removeprefix("$").replace(",", ""))
              for row in table if datetime.strptime(row["date"], "%m/%d/%Y").date() == day}
    plotted = [point for point in chart if datetime.fromtimestamp(point["x"], tz=timezone.utc).date() == day]
    if len(prices) != 1 or not plotted:
        return None
    price, = prices
    for point in plotted:
        name, separator, amount = point["z"]["details"].partition(" Close Price: ")
        if not separator or name.upper() != ticker or Decimal(point["y"]) != price or (
                Decimal(amount.removeprefix("$").replace(",", "")) != price):
            return None
    return price if price.is_finite() and price > 0 else None

def retained_deliveries(previous, sources, basis, cta, receipt_digest):
    deliveries = defaultdict(list)
    if previous is None:
        return deliveries
    stem = "nasdaq-official" if basis == "official" else "nasdaq"
    status = "official-close-and-display-volume" if basis == "official" else "display-close-and-liquidity-only"
    for prior in sorted(previous.glob("attempt-*")):
        if not prior.is_dir() or not re.fullmatch(r"attempt-[A-Za-z0-9]+", prior.name) or prior.resolve() == sources.resolve():
            continue
        try:
            receipt_bytes = (prior / f"{stem}-intake.json").read_bytes()
            receipt = json.loads(receipt_bytes)
            data = (prior / f"{stem}-ledger.json").read_bytes()
            if (receipt["decision"] != cta["decision"] or receipt["ctaReceiptSha256"] != receipt_digest
                    or receipt["quoteLedgerSha256"] != sha256(data).hexdigest()):
                continue
            rows = json.loads(data)
        except (OSError, ValueError, TypeError, KeyError):
            continue
        digest = sha256(receipt_bytes).hexdigest()
        for row in rows:
            if row["status"] == status:
                deliveries[row["ticker"]].append((prior, digest, row))
    return deliveries


def retained_response(deliveries, row, basis, day, session_close):
    choices = []
    ticker = row["ticker"]
    for prior, receipt_digest, record in deliveries:
        if any(record.get(field) != row.get(field) for field in ("securityId", "ticker", "cik", "size")):
            continue
        try:
            path = prior / f"nasdaq-close-{basis}-{day}" / f"{ticker}.json"
            raw = path.read_bytes()
            raw_digest = sha256(raw).hexdigest()
            if raw_digest != record["responseSha256"]:
                continue
            stamp = None
            if basis == "official":
                stamp = record["observedAt"]
                mark = official_close(raw, ticker, day)
                if (stamp is None or stamp != path.with_suffix(".observed").read_text().strip()
                        or datetime.fromisoformat(stamp) <= session_close or mark is None
                        or mark != Decimal(record["quote"]["close"])):
                    continue
                volume = 0
            else:
                values = close_and_volume(raw, ticker, day)
                if values is None:
                    continue
                mark, volume = values
                if (mark, volume) != (Decimal(record["quote"]["close"]), record["quote"]["reportedVolume"]):
                    continue
        except (OSError, AttributeError, InvalidOperation, TypeError, ValueError, KeyError):
            continue
        choices.append((mark, volume, raw, {"responseSha256": raw_digest, "priorReceiptSha256": receipt_digest, "observedAt": stamp}))
    if not choices:
        return None, False
    if len({mark for mark, _, _, _ in choices}) != 1:
        return None, True
    _, _, raw, retained = min(choices, key=lambda choice: choice[1])
    return (raw, retained), False


def save_response(path, raw, stamp=None):
    if stamp is not None:
        path.with_suffix(".observed").write_text(stamp + "\n")
    pending = path.with_suffix(".part")
    pending.write_bytes(raw)
    pending.replace(path)


def screen(sources, output, mode, basis, previous_attempts=None):
    receipt_bytes = (sources / "cta-intake.json").read_bytes()
    cta = json.loads(receipt_bytes)
    public_ledger = (sources / "cta-ledger.json").read_bytes()
    if sha256(public_ledger).hexdigest() != cta["quoteLedgerSha256"]:
        raise ValueError("CTA ledger does not match its receipt.")
    day = date.fromisoformat(cta["decision"]["date"])
    session_close = datetime.fromisoformat(cta["decision"]["closeAt"].replace("Z", "+00:00"))
    prior_deliveries = retained_deliveries(previous_attempts, sources, basis, cta, sha256(receipt_bytes).hexdigest())
    minimum_notional = Decimal(cta["minimumDailyNotionalUsd"])
    display_digest = None
    if basis == "official":
        display_bytes = (sources / "nasdaq-intake.json").read_bytes()
        display = json.loads(display_bytes)
        display_ledger = (sources / "nasdaq-ledger.json").read_bytes()
        if (display["decision"] != cta["decision"] or display["ctaReceiptSha256"] != sha256(receipt_bytes).hexdigest()
                or display["quoteLedgerSha256"] != sha256(display_ledger).hexdigest()):
            raise ValueError("Nasdaq volume ledger does not match its source chain.")
        candidates = [row for row in json.loads(display_ledger) if row["status"] == "display-close-and-liquidity-only"]
        display_digest = sha256(display_bytes).hexdigest()
    else:
        candidates = [row for row in json.loads(public_ledger) if row["status"] == "nasdaq-requires-tape-c-evidence"]
    archived = sources / f"nasdaq-close-{basis}-{day}"
    if mode == "collect":
        archived.mkdir(exist_ok=True)
    pace = Lock()
    backoff = Event()
    last_started = 0

    def collect(row):
        nonlocal last_started
        ticker = row["ticker"]
        if not re.fullmatch(r"[A-Z0-9]+", ticker):
            raise ValueError(f"Unexpected historical-display ticker {ticker!r}")
        if basis == "official":
            url = f"https://api.nasdaq.com/api/company/{ticker}/historical-nocp?timeframe=m1"
        else:
            query = urlencode({"assetclass": "stocks", "fromdate": day - timedelta(days=3), "todate": day, "limit": 5})
            url = f"https://api.nasdaq.com/api/quote/{ticker}/historical?{query}"
        path = archived / f"{ticker}.json"
        if not path.exists():
            retained, conflict = retained_response(prior_deliveries.get(ticker, ()), row, basis, day, session_close)
            if conflict:
                path.with_suffix(".conflict").touch(exist_ok=True)
                return
            if retained:
                raw, pin = retained
                path.with_suffix(".retained").write_text(json.dumps(pin) + "\n")
                save_response(path, raw, pin["observedAt"])
                return
            with pace:
                if backoff.is_set():
                    return
                sleep(max(0, .5 - (monotonic() - last_started)))
                last_started = monotonic()
            try:
                with urlopen(Request(url, headers=HEADERS), timeout=18) as response:
                    raw = response.read(32_769)
            except HTTPError as error:
                if error.code in (403, 429):
                    backoff.set()
                return
            except (OSError, HTTPException):
                # Python 3.9 reports a timed-out socket read as socket.timeout.
                # Keep successful responses and retry missing symbols on a later pass.
                return
            try:
                valid = len(raw) <= 32_768 and isinstance(json.loads(raw), dict)
            except ValueError:
                return
            if valid:
                observed = datetime.now(timezone.utc).isoformat(timespec="milliseconds") if basis == "official" else None
                save_response(path, raw, observed)

    if mode == "collect":
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(collect, candidates))

    ledger = []
    retention = {}
    for row in candidates:
        ticker = row["ticker"]
        file = archived / f"{ticker}.json"
        if file.with_suffix(".conflict").exists():
            if file.exists():
                raise ValueError(f"Conflicting Nasdaq evidence published a close for {ticker}.")
            ledger.append({**row, "status": "conflicting-retained-nasdaq-marks", "quote": None, "responseSha256": None})
            continue
        if file.with_suffix(".retained").exists():
            pin = json.loads(file.with_suffix(".retained").read_bytes())
            if (pin["responseSha256"] != sha256(file.read_bytes()).hexdigest()
                    or not re.fullmatch(r"[a-f0-9]{64}", pin["priorReceiptSha256"])
                    or (basis == "official" and pin["observedAt"] != file.with_suffix(".observed").read_text().strip())):
                raise ValueError(f"Retained Nasdaq evidence changed for {ticker}.")
            retention[ticker] = pin
        if basis == "official":
            mark, digest, observed_at = None, None, None
            status = "official-response-missing"
            if file.exists():
                raw = file.read_bytes()
                digest = sha256(raw).hexdigest()
                observed_at = file.with_suffix(".observed").read_text().strip()
                if datetime.fromisoformat(observed_at) <= session_close:
                    raise ValueError("An official closing price must be observed after the session close.")
                try:
                    mark = official_close(raw, ticker, day)
                except (AttributeError, InvalidOperation, KeyError, TypeError, ValueError):
                    pass
                status = "official-exact-session-mark-unavailable"
            quote = None
            if mark:
                volume = row["quote"]["reportedVolume"]
                status = ("official-close-and-display-volume" if mark * volume >= minimum_notional
                          else "official-close-below-liquidity-floor")
                quote = {"close": str(mark), "reportedVolume": volume, "reportedNotionalUsd": str(mark * volume)}
            ledger.append({**row, "status": status, "quote": quote, "displayResponseSha256": row["responseSha256"],
                           "responseSha256": digest, "observedAt": observed_at})
            continue

        status, quote, digest = "display-response-missing", None, None
        if file.exists():
            raw = file.read_bytes()
            digest = sha256(raw).hexdigest()
            try:
                observed = close_and_volume(raw, ticker, day)
            except (AttributeError, InvalidOperation, KeyError, TypeError, ValueError):
                observed = None
            status = "display-response-unusable"
            if observed:
                price, volume = observed
                status = ("display-close-and-liquidity-only" if price * volume >= minimum_notional
                          else "display-close-below-liquidity-floor")
                quote = {"close": str(price), "reportedVolume": volume, "reportedNotionalUsd": str(price * volume)}
        ledger.append({**row, "status": status, "quote": quote, "responseSha256": digest})

    normalized = (json.dumps(ledger, indent=2) + "\n").encode()
    with output.open("xb") as handle:
        handle.write(normalized)
    receipt = {
        "schemaVersion": 1, "decision": cta["decision"], "ctaReceiptSha256": sha256(receipt_bytes).hexdigest(),
        "source": "https://www.nasdaq.com/market-activity/stocks",
        "quoteLedgerSha256": sha256(normalized).hexdigest(),
        "coverage": {size: dict(sorted(Counter(row["status"] for row in ledger if row["size"] == size).items()))
                     for size in ("large", "mid", "small") if size != "large" or "large" in cta.get("coverage", {})},
        "limit": "Public historical display reports Close/Last. Confirm the nominal regular-session close and share continuity before a registered freeze.",
    }
    if basis == "official":
        receipt.update({
            "source": "https://www.nasdaq.com/market-activity/quotes/historical-nocp",
            "displayVolumeReceiptSha256": display_digest,
            "limit": "Exact dated Nasdaq Official Closing Price from matching table and chart records. The separate historical display supplies volume. Missing target-session closes remain withheld.",
        })
    if retention:
        receipt["retainedResponses"] = len(retention)
        receipt["retainedSourceReceiptSha256"] = sorted({pin["priorReceiptSha256"] for pin in retention.values()})
    return receipt


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    parser.add_argument("mode", choices=("collect", "replay"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--basis", choices=("display", "official"), default="display")
    parser.add_argument("--previous-attempts", type=Path)
    args = parser.parse_args()
    if args.previous_attempts and args.mode != "collect":
        parser.error("Retain prior responses only when collecting a new attempt.")
    print(json.dumps(screen(args.sources, args.output, args.mode, args.basis, args.previous_attempts), indent=2))
