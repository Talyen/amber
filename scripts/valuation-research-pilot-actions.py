"""Reconstruct selected June 2020 pilot successors from pinned public evidence."""

import argparse
from collections import defaultdict
from datetime import date, datetime, timezone
from decimal import Decimal
import gzip
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import runpy
from urllib.parse import parse_qs, urlsplit
import xml.etree.ElementTree as ET


STORE = Path(".valuation-backtest/snapshots/objects")
ROWS = Path(__file__).with_name("read-valuation-ivv-2014-roster.py")
VISIBLE = Path(__file__).with_name("read-valuation-bank-eps-notes.py")
PILOT = Path("research/valuation/pilots/spy-2020q2")
CENT = Decimal("0.01")


def checksum(body):
    return sha256(body).hexdigest()


def checked(path, expected):
    body = path.read_bytes()
    if checksum(body) != expected:
        raise ValueError(f"Evidence hash differs for {path}")
    return body


def original_bytes(directory, manifest):
    result = {}
    archived = {}
    for name, entry in manifest.items():
        if Path(name).name != name:
            raise ValueError(f"Invalid original source name {name}")
        obj = STORE / entry["compressedSha256"]
        incoming = directory / (name + ".gz")
        if not obj.exists():
            checked(incoming, entry["compressedSha256"])
            os.link(incoming, obj)
        packed = checked(obj, entry["compressedSha256"])
        raw = gzip.decompress(packed)
        if not raw or checksum(raw) != entry["rawSha256"]:
            raise ValueError(f"Invalid original source body {name}")
        result[name] = raw
        archived[name] = {"sha256": checksum(packed), "bytes": len(packed)}
    return result, archived


def verify_terms(raw):
    visible = runpy.run_path(VISIBLE)["visible_blocks"]
    reviews = {
        "ibm-separation.htm": (r"November 3, 2021 .{0,350} completed", r"one share of Kyndryl common stock for every five",
                               r"October 25, 2021"),
        "kd-2021-spinoff.htm": (r"November 3, 2021", r"one share of the Company’s common stock for every five",
                                r"November 4, 2021.{0,240}regular-way trading"),
        "ibm-kyndryl-faq.htm": (r"fractional share",),
        "cxo-merger.htm": (r"January 15, 2021.{0,120}completed",
                           r"right to receive 1\.46.{0,100}shares of common stock of ConocoPhillips"),
        "cxo-merger-proxy.htm": (r"cash.{0,70}in lieu of any fractional shares of ConocoPhillips common stock",),
        "cxo-nyse-removal.htm": (r"1\.46 shares of ConocoPhillips Common Stock", r"before market open on January 19, 2021"),
        "cxo-2020q2.htm": (r"\$0\.20 per share for the third quarter of 2020.{0,100}September 28, 2020.{0,100}August 7, 2020",),
        "cxo-2020q3.htm": (r"\$0\.20 per share for the fourth quarter of 2020.{0,100}December 18, 2020.{0,100}November 6, 2020",),
        "kd-2025-annual.htm": (r"Since the Separation, we have not paid cash dividends",),
        "kd-2025q2.htm": (r"We did not declare any dividends in the periods presented",),
    }
    for name, patterns in reviews.items():
        text = " ".join(visible(raw[name]))
        if not all(re.search(pattern, text, re.IGNORECASE) for pattern in patterns):
            raise ValueError(f"Registered action or dividend evidence was not found in {name}")


def cash_schedules(raw, first, last):
    outputs = {}
    parser = runpy.run_path(ROWS)["Rows"]
    for ticker, doc in (("IBM", "ibm-cash-dividends.html"), ("COP", "cop-cash-dividends.html")):
        table = parser()
        table.feed(raw[doc].decode("utf-8"))
        rows = table.rows
        if ticker == "IBM":
            heading = [i for i, row in enumerate(rows) if row[0:1] == ["Dividend Number"]]
            if len(heading) < 2:
                raise ValueError("Cannot distinguish IBM's current dividend table from its historical decades")
            rows = rows[heading[0] + 1:heading[1]]
        cash = defaultdict(list)
        for row in rows:
            if len(row) != 4:
                continue
            if ticker == "IBM":
                key, amount, payable, record = row
                if not key.isdigit() or not amount.startswith("USD "):
                    continue
            else:
                _, record, payable, amount = row
                if not amount.startswith("$"):
                    continue
            if not re.fullmatch(r"\d{2}/\d{2}/\d{2}", record):
                continue
            record = datetime.strptime(record, "%m/%d/%y").date()
            if first <= record <= last:
                cash[record].append({"amount": Decimal(amount.removeprefix("USD ").removeprefix("$")),
                                     "payableDate": datetime.strptime(payable, "%m/%d/%y").date().isoformat()})
        if not cash:
            raise ValueError(f"Missing issuer cash schedule for {ticker}")
        outputs[ticker] = sorted(cash.items())
    return outputs


def secondary_series(raw, ticker):
    result = json.loads(raw[f"{ticker.lower()}-secondary-series.json"])["chart"]["result"][0]
    info = result["meta"]
    if (info["symbol"], info["currency"], info["exchangeName"], info["dataGranularity"]) != (ticker, "USD", "NYQ", "1d"):
        raise ValueError(f"Unexpected secondary price series for {ticker}")

    def session(timestamp):
        return datetime.fromtimestamp(timestamp, timezone.utc).date().isoformat()

    quote = result["indicators"]["quote"][0]
    times = result["timestamp"]
    if len(times) != len(quote["close"]) or len(times) != len(quote["volume"]):
        raise ValueError(f"Unaligned secondary series for {ticker}")
    closes = {session(ts): Decimal(str(close)).quantize(CENT) for ts, close, volume in zip(times, quote["close"], quote["volume"])
              if close is not None and close > 0 and volume is not None and volume > 0}
    events = result.get("events", {})
    dividends = sorted((session(row["date"]), Decimal(str(row["amount"]))) for row in events.get("dividends", {}).values())
    splits = [(session(row["date"]), row["splitRatio"]) for row in events.get("splits", {}).values()]
    return closes, dividends, splits


def dolt_rows(body, revision, source=None):
    data = json.loads(body)
    if data["query_execution_status"] != "Success" or f"AS OF '{revision}'" not in data["sql_query"]:
        raise ValueError("Unexpected market archive response")
    if source is not None and parse_qs(urlsplit(source).query).get("q") != [data["sql_query"]]:
        raise ValueError("Market source query disagrees with the registration")
    return data["rows"]


def quote_rows(rows, day_field):
    result = {}
    for row in rows:
        key = (row["act_symbol"], row[day_field])
        if key in result:
            raise ValueError(f"Duplicate market quote {key}")
        if row["close"] is not None and row["volume"] is not None and Decimal(row["close"]) > 0 and int(row["volume"]) > 0:
            result[key] = Decimal(row["close"])
    return result


def terminal_nport(raw, session, names):
    root = ET.fromstring(raw)
    if root.findtext(".//{*}repPdDate") != session:
        raise ValueError("Wrong SEC terminal holdings period")
    found = defaultdict(list)
    for row in root.findall(".//{*}invstOrSec"):
        isin = row.find("{*}identifiers/{*}isin")
        if isin is not None and isin.get("value") in names and (
                row.findtext("{*}curCd"), row.findtext("{*}units"), row.findtext("{*}fairValLevel"),
                row.findtext("{*}assetCat"), row.findtext("{*}payoffProfile")) == ("USD", "NS", "1", "EC", "Long"):
            held = Decimal(row.findtext("{*}balance"))
            if held > 0:
                found[isin.get("value")].append(Decimal(row.findtext("{*}valUSD")) / held)
    if set(found) != set(names) or any(len(marks) != 1 for marks in found.values()):
        raise ValueError("A terminal stock class was missing or ambiguous in SPY")
    return {security_id: marks[0] for security_id, marks in found.items()}


def child_mark(raw, cusip):
    cover = ET.fromstring(raw["state-street-2025q2-cover.xml"])
    if (cover.findtext(".//{*}cik"), cover.findtext(".//{*}periodOfReport")) != ("0000093751", "06-30-2025"):
        raise ValueError("Wrong State Street 13F filer or period")
    table = ET.fromstring(raw["state-street-2025q2-holdings.xml"])
    rows = [row for row in table.findall(".//{*}infoTable") if row.findtext("{*}cusip") == cusip]
    if len(rows) != 1:
        raise ValueError("Kyndryl terminal class was missing or ambiguous")
    row = rows[0]
    if (row.findtext("{*}nameOfIssuer"), row.findtext("{*}titleOfClass"), row.findtext(".//{*}sshPrnamtType")) != (
            "KYNDRYL HLDGS INC", "COMMON STOCK", "SH"):
        raise ValueError("Unexpected Kyndryl terminal class")
    shares = int(row.findtext(".//{*}sshPrnamt"))
    value = int(row.findtext("{*}value"))
    if shares <= 0 or value <= 0:
        raise ValueError("Missing positive Kyndryl holding")
    return Decimal(value) / shares, {"cusip": cusip, "shares": shares, "valueUsd": value}


def reconcile_cash(ticker, issuer, dividends, quotes, external, source, secondary_source, after, last, spin_date):
    prior_closes, vendor_events, splits = external
    history = [(d, amt) for d, amt in vendor_events if after < d <= last]
    roster = [(d, rows) for d, rows in issuer if after < d.isoformat() <= last]
    if len(history) != len(roster):
        raise ValueError(f"Different issuer and market cash counts for {ticker}")
    cash_records = []
    for (record, components), (ex_date, provider_amount) in zip(roster, history):
        nominal = sum(row["amount"] for row in components)
        delta = (record - date.fromisoformat(ex_date)).days
        if not 0 <= delta <= 4 or any(row["payableDate"] < record.isoformat() for row in components):
            raise ValueError(f"Unmatched cash date for {ticker} at {ex_date}")
        expected = nominal
        if ticker == "IBM" and ex_date < spin_date:
            expected = nominal / Decimal("1.046")
        if abs(provider_amount - expected) > Decimal("0.000002"):
            raise ValueError(f"Cash basis disagreement for {ticker} at {ex_date}")
        original = dividends.get((ticker, ex_date))
        if original is None or Decimal(original["amount"]) not in {components[0]["amount"], nominal}:
            raise ValueError(f"Original market cash row disagrees for {ticker} at {ex_date}")
        close = quotes.get((ticker, ex_date))
        quote_source = source
        if close is None and ticker == "COP" and ex_date == "2022-11-14":
            close = prior_closes[ex_date]
            for day in ("2022-11-11", "2022-11-15"):
                if prior_closes[day] != quotes.get((ticker, day)):
                    raise ValueError("Secondary close disagrees with the adjacent raw-price controls")
            quote_source = secondary_source
        if close is None:
            raise ValueError(f"Missing unadjusted reinvestment close for {ticker} at {ex_date}")
        if ticker == "COP" and close != prior_closes.get(ex_date):
            raise ValueError(f"Raw close sources disagree for {ticker} at {ex_date}")
        if ticker == "IBM":
            comparable = close / Decimal("1.046") if ex_date < spin_date else close
            if abs(prior_closes[ex_date] - comparable) > CENT:
                raise ValueError(f"Unreconciled IBM price basis at {ex_date}")
        cash_records.append({"exDate": ex_date, "recordDate": record.isoformat(),
                             "components": [{"amount": str(row["amount"]), "payableDate": row["payableDate"]} for row in components],
                             "amount": str(nominal), "secondaryAmount": str(provider_amount), "close": str(close),
                             "originalArchiveAmount": original["amount"], "quoteSource": quote_source})
    if splits != ([(spin_date, "1046:1000")] if ticker == "IBM" else []):
        raise ValueError(f"Unexpected vendor share-event history for {ticker}")
    return cash_records


def add_actions(root, source_directory, outcome_directory):
    path = root / "corporate-action-supplement-registration.json"
    plan_raw = path.read_bytes()
    plan = json.loads(plan_raw)
    meta = plan["sources"]
    raw, refs = original_bytes(source_directory, meta)
    verify_terms(raw)
    url = lambda name: meta[name]["source"]
    outcome_hash = plan["baseEvidenceSha256"]
    original = json.loads(checked(STORE / outcome_hash, outcome_hash))
    decision_dir = root / "decision-v2"
    manifest = json.loads(checked(decision_dir / "manifest.json", plan["decisionManifestSha256"]))
    freeze = json.loads(checked(root / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(root / "policy.json", manifest["policySha256"]))
    revision = policy["decisionQuote"]["revision"]
    decision, entry, forecast_exit, portfolio_exit = (freeze[key][:10] for key in (
        "decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    if plan["schemaVersion"] != 1 or original["decisionManifestSha256"] != plan["decisionManifestSha256"] or (
            decision, entry, forecast_exit, portfolio_exit) != ("2020-06-30", "2020-07-01", "2025-06-30", plan["coverageEnd"]):
        raise ValueError("Unregistered pilot evidence or clocks")
    anchors = {row["securityId"]: row for row in map(json.loads, checked(
        decision_dir / "decisions.jsonl", manifest["artifacts"]["decisions.jsonl"]).splitlines())}
    portfolios = json.loads(checked(decision_dir / "portfolios.json", manifest["artifacts"]["portfolios.json"]))
    market = defaultdict(list)
    for name, digest in sorted(original["marketArtifacts"].items()):
        market[name.split("-")[0]].extend(dolt_rows(checked(outcome_directory / name, digest), revision))
    closes = quote_rows(market["closes"], "date")
    for extra in ("cop-close-repairs.json", "kd-closes.json"):
        for key, close in quote_rows(dolt_rows(raw[extra], revision, url(extra)), "date").items():
            if closes.setdefault(key, close) != close:
                raise ValueError(f"Supplement quote disagrees with the original market archive at {key}")
    for absence in ("child-corporate-action-check.json", "child-split-check.json"):
        if dolt_rows(raw[absence], revision, url(absence)):
            raise ValueError(f"Unexpected share-basis event in {absence}")
    reinvestment = quote_rows(market["dividends"], "ex_date")
    for key, close in closes.items():
        if key in reinvestment and reinvestment[key] != close:
            raise ValueError(f"Conflicting raw quote at {key}")
        reinvestment[key] = close
    original_cash = {(row["act_symbol"], row["ex_date"]): row for row in market["dividends"]}
    if len(original_cash) != len(market["dividends"]):
        raise ValueError("Duplicate original dividend rows")
    forecasts = {row["securityId"]: row for row in original["rows"]}
    positions = plan["positions"]
    ibm, cxo = positions["IBM"], positions["CXO"]
    spin, merger = ibm["event"], cxo["event"]
    if (spin["session"], spin["regularWayExDate"], spin["shareRatio"], merger["session"], merger["shareRatio"],
            merger["firstUnlistedSession"]) != ("2021-11-03", "2021-11-04", "0.2", "2021-01-15", "1.46", "2021-01-19"):
        raise ValueError("Registered terms disagree with corroborated filing terms")
    cash = cash_schedules(raw, date.fromisoformat(decision), date.fromisoformat(portfolio_exit))
    quote_source = original["marketSource"]
    secondary = {ticker: secondary_series(raw, ticker) for ticker in ("IBM", "COP", "KD")}
    histories = {}
    for ticker, after, source_file in (("IBM", decision, "ibm-cash-dividends.html"), ("COP", merger["session"], "cop-cash-dividends.html")):
        records = reconcile_cash(ticker, cash[ticker], original_cash, reinvestment, secondary[ticker], quote_source,
                                 url(f"{ticker.lower()}-secondary-series.json"),
                                 after, portfolio_exit, spin["regularWayExDate"])
        for record in records:
            record["amountSource"] = url(source_file)
        histories[ticker] = records
    cxo_rows = [("2020-08-06", "2020-08-07", "2020-09-28", "cxo-2020q2.htm"),
                ("2020-11-05", "2020-11-06", "2020-12-18", "cxo-2020q3.htm")]
    if set(key for t, key in original_cash if t == "CXO") != {row[0] for row in cxo_rows}:
        raise ValueError("Unexpected original Concho dividend dates")
    histories["CXO"] = []
    for ex_date, record, paid, document in cxo_rows:
        k = ("CXO", ex_date)
        if Decimal(original_cash[k]["amount"]) != Decimal("0.20"):
            raise ValueError("Concho distribution differs from its original filing")
        histories["CXO"].append({"exDate": ex_date, "recordDate": record,
                                 "components": [{"amount": "0.20", "payableDate": paid}], "amount": "0.20",
                                 "close": str(reinvestment[k]), "amountSource": url(document), "quoteSource": quote_source})
    _, kd_dividends, kd_splits = secondary["KD"]
    if kd_dividends or kd_splits:
        raise ValueError("Unreconciled Kyndryl share basis")
    xml = next(outcome_directory.glob(f"{forecast_exit}-spy-*.xml"))
    nport = terminal_nport(checked(xml, original["terminalHoldingsSha256"]), forecast_exit,
                           {ibm["securityId"].split(":")[1], merger["successorId"].split(":")[1]})
    kd_mark, kd_holding = child_mark(raw, spin["childCusip"])
    terminal_classes = {
        ibm["securityId"]: ("IBM", nport[ibm["securityId"].split(":")[1]]),
        merger["successorId"]: ("COP", nport[merger["successorId"].split(":")[1]]),
        spin["childId"]: ("KD", kd_mark),
    }
    for ticker, mark in terminal_classes.values():
        if abs(closes[(ticker, forecast_exit)] - mark) > CENT:
            raise ValueError(f"Terminal class mark could not corroborate {ticker}")
        terminal_series, _, _ = secondary[ticker]
        for day in (forecast_exit, portfolio_exit):
            if terminal_series.get(day) != closes[(ticker, day)]:
                raise ValueError(f"Unreconciled terminal market close for {ticker} at {day}")

    def cash_actions(ticker, security_id):
        return [{"type": "dividend", "session": row["exDate"], "securityId": security_id, "amount": float(row["amount"]),
                 "source": row["amountSource"], "reinvestAt": {"session": row["exDate"], "close": float(row["close"]),
                                                              "source": row["quoteSource"]}} for row in histories[ticker]]

    results = {}
    for ticker, position in positions.items():
        sid = position["securityId"]
        anchor, old = anchors[sid], forecasts[sid]
        if (anchor["ticker"], anchor["issuerId"], old["ticker"], old["reason"]) != (
                ticker, position["issuerId"], ticker, "corporate-action-chain-unreviewed"):
            raise ValueError("Study case is unavailable or was already scored")
        if old["fromExecution"]["entry"]["close"] != float(closes[(ticker, entry)]):
            raise ValueError(f"Fills differ from the original pilot for {ticker}")
        actions = cash_actions(ticker, sid)
        if ticker == "IBM":
            actions.append({"type": "distribution", "securityId": sid, "session": spin["session"], "childId": spin["childId"],
                            "sharesPerParent": float(spin["shareRatio"]), "source": url("kd-2021-spinoff.htm")})
            successors = (sid, spin["childId"])
        else:
            actions.append({"type": "exit", "securityId": sid, "session": merger["session"], "source": url("cxo-merger.htm"),
                            "successor": {"securityId": merger["successorId"], "sharesPerOld": float(merger["shareRatio"])}})
            actions.extend(cash_actions("COP", merger["successorId"]))
            successors = (merger["successorId"],)
        actions.sort(key=lambda item: item["session"])
        if len({(a["session"], a["securityId"]) for a in actions}) != len(actions):
            raise ValueError(f"Unreconciled same-session action order for {ticker}")

        def path(start_quote, end):
            return {"status": "filled", "entry": start_quote, "actions": actions,
                    "endQuotes": {key: {"session": end, "close": float(closes[(terminal_classes[key][0], end)]),
                                        "source": quote_source} for key in successors}}

        forecasts[sid] = {**old, "reason": None, "terminalClassCorroborated": True,
                          "fromDecision": path({"session": decision, "close": anchor["decisionPrice"], "source": "Frozen decision ledger"},
                                               forecast_exit),
                          "fromExecution": path(old["fromExecution"]["entry"], portfolio_exit)}
        results[ticker] = {"securityId": sid, "cashDistributionSessions": sum(a["type"] == "dividend" for a in actions),
                           "selectedWeights": {name: sum(row["weight"] for row in strategy["intended"] if row["securityId"] == sid)
                                               for name, strategy in portfolios.items()},
                           "terminalClasses": {key: {"markUsd": str(terminal_classes[key][1]),
                                                     "forecastCloseUsd": str(closes[(terminal_classes[key][0], forecast_exit)])}
                                               for key in successors}}
    supplement = {**original, "rows": [forecasts[row["securityId"]] for row in original["rows"]],
                  "corporateActionSupplement": {"registrationSha256": checksum(plan_raw), "priorEvidenceSha256": outcome_hash}}
    receipt = {"schemaVersion": 1, "registrationSha256": checksum(plan_raw), "baseEvidenceSha256": outcome_hash,
               "decisionManifestSha256": plan["decisionManifestSha256"], "sourceObjects": refs,
               "sourceCodeSha256": {file.name: checksum(file.read_bytes()) for file in (Path(__file__), ROWS, VISIBLE)},
               "results": results, "kyndrylTerminalHolding": kd_holding, "dividendAudit": histories}
    return supplement, receipt


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    parser.add_argument("original_market_inputs", type=Path)
    parser.add_argument("new_evidence", type=Path)
    parser.add_argument("new_audit", type=Path)
    args = parser.parse_args()
    if args.new_evidence.exists() or args.new_audit.exists():
        parser.error("Provide new output file paths")
    evidence, audit = add_actions(PILOT, args.sources, args.original_market_inputs)
    encoded = (json.dumps(evidence, separators=(",", ":")) + "\n").encode()
    audit["outcomeEvidenceSha256"] = checksum(encoded)
    with args.new_evidence.open("xb") as output:
        output.write(encoded)
    with args.new_audit.open("x") as output:
        json.dump(audit, output, indent=2)
        output.write("\n")
